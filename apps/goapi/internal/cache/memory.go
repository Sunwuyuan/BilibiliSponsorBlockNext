package cache

import (
	"bytes"
	"container/list"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"bsb/goapi/internal/status/metrics"
)

type memoryEntry struct {
	key     string
	data    []byte
	digest  string
	size    int
	expires time.Time
}
type memoryCache struct {
	mu                            sync.Mutex
	lru                           list.List
	entries                       map[string]*list.Element
	capacity, size, keyBytes      int
	ready                         bool
	generation                    uint64
	hits, misses, uncached        int64
	lastInvalidation, lastMessage int64
}

// Shadow ownership, temporary VIP, user features and channel identity are authoritative primary reads.
var localPrefixes = []string{"segments.v5.", "segments.groups.v5.", "labels.v2.", "labels.hash.v3.", "reputation.v1.user."}

func localKey(key string) bool {
	for _, p := range localPrefixes {
		if strings.HasPrefix(key, p) {
			return true
		}
	}
	return false
}

func (s *Store) MemoryStats() metrics.MemoryStats {
	if s == nil || s.memory == nil {
		return metrics.MemoryStats{}
	}
	m := s.memory
	m.mu.Lock()
	defer m.mu.Unlock()
	return metrics.MemoryStats{Hits: m.hits, Misses: m.misses, UncachedMisses: m.uncached, Length: len(m.entries), Size: m.size, Capacity: m.capacity, LastInvalidation: m.lastInvalidation, LastInvalidationMessage: m.lastMessage}
}

func (m *memoryCache) remove(el *list.Element) {
	v := el.Value.(memoryEntry)
	m.size -= v.size
	m.keyBytes -= len(v.key)
	delete(m.entries, v.key)
	m.lru.Remove(el)
}
func (m *memoryCache) reset(ready bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.generation++
	m.ready = ready
	if len(m.entries) > 0 {
		m.lastInvalidation = time.Now().UnixMilli()
	}
	clear(m.entries)
	m.lru.Init()
	m.size = 0
	m.keyBytes = 0
}
func (m *memoryCache) invalidate(keys []string, message bool) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.generation++
	now := time.Now().UnixMilli()
	if message {
		m.lastMessage = now
	}
	for _, key := range keys {
		if el := m.entries[key]; el != nil {
			m.remove(el)
			m.lastInvalidation = now
		}
	}
}

func (m *memoryCache) lookup(key string) (memoryEntry, uint64, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if el := m.entries[key]; el != nil {
		v := el.Value.(memoryEntry)
		if time.Now().Before(v.expires) {
			m.lru.MoveToFront(el)
			return v, m.generation, true
		}
		m.remove(el)
	}
	return memoryEntry{}, m.generation, false
}

func (m *memoryCache) put(v memoryEntry, generation uint64) {
	// The Node LRU charges String.length, measured in UTF-16 code units. Keep a
	// separate key budget so empty payloads and long request keys are also bounded.
	// A UTF-16 code unit occupies at most three bytes in a valid UTF-8 string.
	if len(v.data)/3 > m.capacity {
		return
	}
	for _, r := range string(v.data) {
		v.size += utf16.RuneLen(r)
	}
	v.size = max(1, v.size)
	keyLimit := max(1024, m.capacity)
	if v.size > m.capacity || len(v.key) > keyLimit {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.ready || generation != m.generation || !time.Now().Before(v.expires) {
		return
	}
	if el := m.entries[v.key]; el != nil {
		m.remove(el)
	}
	for m.size > m.capacity-v.size || m.keyBytes > keyLimit-len(v.key) {
		m.remove(m.lru.Back())
	}
	v.data = bytes.Clone(v.data)
	m.entries[v.key] = m.lru.PushFront(v)
	m.size += v.size
	m.keyBytes += len(v.key)
}

func (m *memoryCache) record(hit, eligible bool) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if hit {
		m.hits++
	} else if eligible {
		m.misses++
	} else {
		m.uncached++
	}
}
