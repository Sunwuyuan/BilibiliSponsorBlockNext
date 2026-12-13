// Package metrics records dependency activity at shared client and driver entry points.
package metrics

import (
	"sync"
	"time"
)

type window struct {
	mu          sync.Mutex
	samples     [200]float64
	count, next int
	sum         float64
}

func (w *window) add(start time.Time) {
	ms := float64(time.Since(start)) / float64(time.Millisecond)
	w.mu.Lock()
	defer w.mu.Unlock()
	w.sum += ms - w.samples[w.next]
	w.samples[w.next] = ms
	w.next = (w.next + 1) % len(w.samples)
	if w.count < len(w.samples) {
		w.count++
	}
}
func (w *window) average() float64 {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.count == 0 {
		return 0
	}
	return w.sum / float64(w.count)
}
