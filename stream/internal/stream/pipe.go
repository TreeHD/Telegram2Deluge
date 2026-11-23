package stream

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"sync"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

const blockSize = 256 * 1024 // 256KB — balance between TTFB and throughput

const (
	// blockTimeout bounds a single upload.getFile call so a stalled MTProto
	// connection triggers a retry/failover instead of freezing playback.
	blockTimeout = 15 * time.Second
	// maxBlockAttempts is the number of tries per block across all workers.
	maxBlockAttempts = 6
	// maxInlineFloodWait is the longest FLOOD_WAIT we sleep through on the
	// same worker; longer waits fail over to another worker instead.
	maxInlineFloodWait = 3 * time.Second
	// errorCooldown keeps a worker that timed out or errored out of rotation.
	errorCooldown = 30 * time.Second
)

// RefreshLocation re-resolves the file location (fresh file_reference).
type RefreshLocation func(ctx context.Context) (tg.InputFileLocationClass, error)

type Pipe struct {
	ctx    context.Context
	cancel context.CancelFunc

	pool      *WorkerPool
	messageID int
	worker    *Worker // owned by prefetch goroutine
	refresh   RefreshLocation

	location tg.InputFileLocationClass
	start    int64
	end      int64

	blockQueue chan []byte

	currentBlock []byte
	blockOffset  int64
	bytesRead    int64
	totalBytes   int64

	closeOnce sync.Once
}

// NewPipe streams bytes [start, end] of location. It takes ownership of
// worker (acquired from pool) and releases it when streaming stops.
func NewPipe(ctx context.Context, pool *WorkerPool, messageID int, worker *Worker, location tg.InputFileLocationClass, refresh RefreshLocation, start, end int64) (io.ReadCloser, error) {
	if start > end {
		pool.Release(worker)
		return nil, fmt.Errorf("invalid range: start (%d) > end (%d)", start, end)
	}

	ctx, cancel := context.WithCancel(ctx)
	totalBytes := end - start + 1

	p := &Pipe{
		ctx:        ctx,
		cancel:     cancel,
		pool:       pool,
		messageID:  messageID,
		worker:     worker,
		refresh:    refresh,
		location:   location,
		start:      start,
		end:        end,
		totalBytes: totalBytes,
		blockQueue: make(chan []byte, 8),
	}

	go p.prefetch()
	return p, nil
}

func (p *Pipe) Read(buf []byte) (n int, err error) {
	if p.bytesRead >= p.totalBytes {
		return 0, io.EOF
	}

	if p.blockOffset >= int64(len(p.currentBlock)) {
		select {
		case block, ok := <-p.blockQueue:
			if !ok {
				if p.bytesRead >= p.totalBytes {
					return 0, io.EOF
				}
				return 0, io.ErrUnexpectedEOF
			}
			p.currentBlock = block
			p.blockOffset = 0
		case <-p.ctx.Done():
			return 0, p.ctx.Err()
		}
	}

	n = copy(buf, p.currentBlock[p.blockOffset:])
	p.blockOffset += int64(n)
	p.bytesRead += int64(n)
	return n, nil
}

func (p *Pipe) Close() error {
	p.closeOnce.Do(func() {
		p.cancel()
	})
	return nil
}

func (p *Pipe) prefetch() {
	defer close(p.blockQueue)
	defer func() { p.pool.Release(p.worker) }()

	sent := int64(0)
	offset := p.start - (p.start % blockSize)
	skipBytes := p.start - offset

	for sent < p.totalBytes {
		if p.ctx.Err() != nil {
			return
		}

		data, err := p.fetchBlock(offset)
		if err != nil {
			if p.ctx.Err() == nil {
				log.Printf("[pipe] msg %d: giving up at offset %d (worker %d): %v", p.messageID, offset, p.worker.ID, err)
			}
			return
		}
		if len(data) == 0 {
			log.Printf("[pipe] msg %d: empty block at offset %d, stopping", p.messageID, offset)
			return
		}

		if skipBytes > 0 {
			if skipBytes >= int64(len(data)) {
				offset += blockSize
				skipBytes -= int64(len(data))
				continue
			}
			data = data[skipBytes:]
			skipBytes = 0
		}

		remaining := p.totalBytes - sent
		if int64(len(data)) > remaining {
			data = data[:remaining]
		}

		select {
		case p.blockQueue <- data:
		case <-p.ctx.Done():
			return
		}

		sent += int64(len(data))
		offset += blockSize
	}
}

// fetchBlock downloads one block, retrying on timeouts and transient errors,
// refreshing expired file references, and failing over to other workers.
func (p *Pipe) fetchBlock(offset int64) ([]byte, error) {
	var lastErr error
	refreshed := false

	for attempt := 0; attempt < maxBlockAttempts; attempt++ {
		data, err := p.downloadBlock(offset)
		if err == nil {
			return data, nil
		}
		if p.ctx.Err() != nil {
			return nil, p.ctx.Err()
		}
		lastErr = err

		if d, ok := tgerr.AsFloodWait(err); ok {
			if d <= maxInlineFloodWait {
				if !p.sleep(d) {
					return nil, p.ctx.Err()
				}
				continue
			}
			p.switchWorker(d + time.Second)
			continue
		}

		if tgerr.Is(err, "FILE_REFERENCE_EXPIRED", "FILE_REFERENCE_INVALID") && !refreshed && p.refresh != nil {
			refreshed = true
			loc, rerr := p.refresh(p.ctx)
			if rerr != nil {
				return nil, fmt.Errorf("refresh file reference: %w", rerr)
			}
			p.location = loc
			log.Printf("[pipe] msg %d: refreshed file reference", p.messageID)
			continue
		}

		if rpcErr, ok := tgerr.As(err); ok && rpcErr.Code == 400 {
			// Request is invalid regardless of worker (e.g. bad offset/limit).
			return nil, err
		}

		log.Printf("[pipe] msg %d: block at %d failed on worker %d (attempt %d): %v", p.messageID, offset, p.worker.ID, attempt+1, err)
		p.switchWorker(errorCooldown)
		if !p.sleep(time.Duration(attempt) * 200 * time.Millisecond) {
			return nil, p.ctx.Err()
		}
	}

	return nil, lastErr
}

func (p *Pipe) switchWorker(cooldown time.Duration) {
	p.worker = p.pool.Failover(p.messageID, p.worker, cooldown)
}

func (p *Pipe) sleep(d time.Duration) bool {
	if d <= 0 {
		return p.ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-p.ctx.Done():
		return false
	}
}

func (p *Pipe) downloadBlock(offset int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(p.ctx, blockTimeout)
	defer cancel()

	res, err := p.worker.Client.API().UploadGetFile(ctx, &tg.UploadGetFileRequest{
		Offset:   offset,
		Limit:    blockSize,
		Location: p.location,
	})
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) && p.ctx.Err() == nil {
			return nil, fmt.Errorf("upload.getFile timed out after %s", blockTimeout)
		}
		return nil, err
	}

	switch result := res.(type) {
	case *tg.UploadFile:
		return result.Bytes, nil
	default:
		return nil, fmt.Errorf("unexpected response type: %T", res)
	}
}
