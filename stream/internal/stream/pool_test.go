package stream

import (
	"testing"
	"time"
)

func newTestPool(n int) *WorkerPool {
	p := &WorkerPool{sticky: make(map[int]*affinity)}
	for i := 0; i < n; i++ {
		p.workers = append(p.workers, &Worker{ID: i})
	}
	return p
}

func TestAcquireIsStickyPerMessage(t *testing.T) {
	p := newTestPool(4)

	first := p.Acquire(100)
	for i := 0; i < 20; i++ {
		w := p.Acquire(100)
		if w.ID != first.ID {
			t.Fatalf("request %d for msg 100 went to worker %d, want %d", i, w.ID, first.ID)
		}
		p.Release(w)
	}
	p.Release(first)
}

func TestAcquireSpreadsDifferentMessages(t *testing.T) {
	p := newTestPool(4)

	seen := map[int]bool{}
	for msg := 1; msg <= 4; msg++ {
		seen[p.Acquire(msg).ID] = true // held, so load steers to idle workers
	}
	if len(seen) != 4 {
		t.Fatalf("4 concurrent messages used %d workers, want 4", len(seen))
	}
}

func TestFailoverRebindsAndCoolsDown(t *testing.T) {
	p := newTestPool(3)

	bad := p.Acquire(7)
	next := p.Failover(7, bad, time.Minute)
	if next.ID == bad.ID {
		t.Fatalf("failover returned the failed worker %d", bad.ID)
	}

	again := p.Acquire(7)
	if again.ID != next.ID {
		t.Fatalf("after failover msg 7 went to worker %d, want %d", again.ID, next.ID)
	}

	for msg := 50; msg < 60; msg++ {
		if w := p.Acquire(msg); w.ID == bad.ID {
			t.Fatalf("cooling worker %d was assigned msg %d", bad.ID, msg)
		}
	}
}

func TestFailoverSingleWorker(t *testing.T) {
	p := newTestPool(1)
	w := p.Acquire(1)
	if got := p.Failover(1, w, time.Second); got.ID != 0 {
		t.Fatalf("single-worker failover returned %d", got.ID)
	}
	if a := w.active; a != 1 {
		t.Fatalf("active=%d after failover, want 1", a)
	}
}
