package stream

import (
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"tg-stream/internal/config"

	"github.com/celestix/gotgproto"
	"github.com/celestix/gotgproto/sessionMaker"
	"github.com/glebarez/sqlite"
	"github.com/gotd/td/tg"
)

type Worker struct {
	ID     int
	Client *gotgproto.Client

	active    int64 // in-flight pipes (atomic)
	coolUntil int64 // unix nanos; worker is skipped for new work until then (atomic)
}

func (w *Worker) cooling(now time.Time) bool {
	return atomic.LoadInt64(&w.coolUntil) > now.UnixNano()
}

// affinityTTL controls how long a message stays pinned to the same worker
// after its last request. Players issue many Range requests for one video
// (initial probe, moov atom at the tail, every seek); keeping them on a single
// MTProto session avoids cold DC connections and inconsistent latency.
const affinityTTL = 15 * time.Minute

type affinity struct {
	worker   int
	lastUsed time.Time
}

type WorkerPool struct {
	workers []*Worker
	index   uint64

	mu     sync.Mutex
	sticky map[int]*affinity
}

func NewWorkerPool(cfg *config.Config, count int) (*WorkerPool, error) {
	if count < 1 {
		count = 1
	}

	pool := &WorkerPool{
		workers: make([]*Worker, 0, count),
		sticky:  make(map[int]*affinity),
	}

	for i := 0; i < count; i++ {
		sessionPath := cfg.SessionPath
		if i > 0 {
			sessionPath = fmt.Sprintf("%s.%d", cfg.SessionPath, i)
		}

		client, err := gotgproto.NewClient(
			int(cfg.ApiID),
			cfg.ApiHash,
			gotgproto.ClientTypeBot(cfg.BotToken),
			&gotgproto.ClientOpts{
				Session:          sessionMaker.SqlSession(sqlite.Open(sessionPath)),
				DisableCopyright: true,
			},
		)
		if err != nil {
			if i == 0 {
				return nil, err
			}
			log.Printf("[pool] Worker %d failed to start: %v (continuing with %d workers)", i, err, len(pool.workers))
			break
		}

		pool.workers = append(pool.workers, &Worker{ID: len(pool.workers), Client: client})
		log.Printf("[pool] Worker %d started as @%s", i, client.Self.Username)
	}

	// Bot accounts cannot call messages.getDialogs. A configured hash supports
	// streaming existing messages immediately after a fresh session is created.
	if cfg.UploadChatAccessHash != 0 {
		channelID := channelIDFromChatID(cfg.UploadChat)
		setAccessHash(channelID, cfg.UploadChatAccessHash)
		log.Printf("[pool] Loaded configured access hash for channel %d", channelID)
	}

	// Peer storage is also populated from new channel updates received after
	// startup, which makes future restarts work without the configured value.
	if cfg.UploadChat != 0 && cfg.UploadChatAccessHash == 0 {
		pool.resolveChannel(cfg.UploadChat)
	}

	go pool.gcAffinity()

	return pool, nil
}

func (p *WorkerPool) resolveChannel(chatID int64) {
	channelID := channelIDFromChatID(chatID)

	for i, worker := range p.workers {
		peer := worker.Client.PeerStorage.GetInputPeerById(chatID)
		switch inputPeer := peer.(type) {
		case *tg.InputPeerChannel:
			if inputPeer.AccessHash != 0 {
				setAccessHash(channelID, inputPeer.AccessHash)
				log.Printf("[pool] Resolved channel %d from worker %d peer storage (hash=%d)", channelID, i, inputPeer.AccessHash)
				return
			}
		}
	}

	log.Printf("[pool] Missing access hash for channel %d; set UPLOAD_CHAT_ACCESS_HASH to stream existing messages after a fresh session", channelID)
}

func channelIDFromChatID(chatID int64) int64 {
	channelID := chatID
	if channelID < 0 {
		s := fmt.Sprintf("%d", -channelID)
		if len(s) > 3 && s[:3] == "100" {
			fmt.Sscanf(s[3:], "%d", &channelID)
		}
	}
	return channelID
}

// Acquire returns the worker pinned to messageID, assigning the least-loaded
// healthy worker on first use. The caller must Release the worker when done.
func (p *WorkerPool) Acquire(messageID int) *Worker {
	if len(p.workers) == 0 {
		return nil
	}

	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()

	if a, ok := p.sticky[messageID]; ok {
		w := p.workers[a.worker]
		if !w.cooling(now) {
			a.lastUsed = now
			atomic.AddInt64(&w.active, 1)
			return w
		}
	}

	w := p.pickLocked(now, nil)
	p.sticky[messageID] = &affinity{worker: w.ID, lastUsed: now}
	atomic.AddInt64(&w.active, 1)
	return w
}

// Failover releases bad, puts it on cooldown, and returns a different worker
// (now pinned to messageID). If no other worker exists, bad is returned again.
func (p *WorkerPool) Failover(messageID int, bad *Worker, cooldown time.Duration) *Worker {
	now := time.Now()
	if cooldown > 0 {
		atomic.StoreInt64(&bad.coolUntil, now.Add(cooldown).UnixNano())
	}
	atomic.AddInt64(&bad.active, -1)

	p.mu.Lock()
	defer p.mu.Unlock()

	w := p.pickLocked(now, bad)
	if w.ID != bad.ID {
		log.Printf("[pool] msg %d: worker %d -> worker %d (cooldown %s)", messageID, bad.ID, w.ID, cooldown)
	}
	p.sticky[messageID] = &affinity{worker: w.ID, lastUsed: now}
	atomic.AddInt64(&w.active, 1)
	return w
}

func (p *WorkerPool) Release(w *Worker) {
	if w != nil {
		atomic.AddInt64(&w.active, -1)
	}
}

// pickLocked chooses the healthy worker with the fewest in-flight pipes,
// rotating the starting point so ties spread across workers. When every
// candidate is cooling down, the one that recovers soonest is chosen.
func (p *WorkerPool) pickLocked(now time.Time, exclude *Worker) *Worker {
	n := len(p.workers)
	start := int(atomic.AddUint64(&p.index, 1) % uint64(n))

	var best, soonest *Worker
	for k := 0; k < n; k++ {
		w := p.workers[(start+k)%n]
		if exclude != nil && w.ID == exclude.ID && n > 1 {
			continue
		}
		if w.cooling(now) {
			if soonest == nil || atomic.LoadInt64(&w.coolUntil) < atomic.LoadInt64(&soonest.coolUntil) {
				soonest = w
			}
			continue
		}
		if best == nil || atomic.LoadInt64(&w.active) < atomic.LoadInt64(&best.active) {
			best = w
		}
	}
	if best != nil {
		return best
	}
	if soonest != nil {
		return soonest
	}
	return exclude
}

func (p *WorkerPool) gcAffinity() {
	for {
		time.Sleep(time.Minute)
		now := time.Now()
		p.mu.Lock()
		for id, a := range p.sticky {
			if now.Sub(a.lastUsed) > affinityTTL {
				delete(p.sticky, id)
			}
		}
		p.mu.Unlock()
	}
}

func (p *WorkerPool) Resolver() *gotgproto.Client {
	if len(p.workers) == 0 {
		return nil
	}
	return p.workers[0].Client
}

func (p *WorkerPool) Size() int {
	return len(p.workers)
}
