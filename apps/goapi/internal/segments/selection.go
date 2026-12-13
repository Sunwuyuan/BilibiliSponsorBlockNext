package segments

import (
	"context"
	"math"
	"math/rand/v2"
	"slices"

	"bsb/goapi/internal/cache"
)

type segment struct {
	CID            string     `json:"cid"`
	Category       string     `json:"category"`
	Action         string     `json:"actionType"`
	Times          [2]float64 `json:"segment"`
	UUID           string     `json:"UUID"`
	Duration       float64    `json:"videoDuration"`
	Locked         int        `json:"locked"`
	Votes          int        `json:"votes"`
	Description    string     `json:"description"`
	video          string
	user           string
	hidden, shadow int
	submitted      int64
	reputation     float64
	source         *record
}

type group struct {
	members    []segment
	locked     bool
	votes      int
	reputation float64
}

func overlaps(a, b segment) bool {
	if a.Category != b.Category {
		return false
	}
	fraction := (math.Min(a.Times[1], b.Times[1]) - math.Max(a.Times[0], b.Times[0])) / (math.Max(a.Times[1], b.Times[1]) - math.Min(a.Times[0], b.Times[0]))
	return fraction >= 0.6 || (a.Action == b.Action && fraction >= 0.1)
}

func best[T any](items []T, weight func(T) float64) T {
	winner := items[0]
	score := weight(winner)
	ties := 1
	for _, v := range items[1:] {
		w := weight(v)
		if w > score {
			winner, score, ties = v, w, 1
		} else if w == score {
			ties++
			if rand.IntN(ties) == 0 {
				winner = v
			}
		}
	}
	return winner
}

func buildGroups(items []segment) []group {
	var groups []group
	start := 0
	end := math.Inf(-1)
	for _, s := range items {
		if s.Times[0] >= end {
			start = len(groups)
		}
		end = math.Max(end, s.Times[1])
		idx := len(groups)
		for i := start; i < len(groups); i++ {
			if slices.ContainsFunc(groups[i].members, func(other segment) bool { return overlaps(s, other) }) {
				idx = i
				break
			}
		}
		if idx == len(groups) {
			groups = append(groups, group{})
		}
		g := &groups[idx]
		g.members = append(g.members, s)
		g.locked = g.locked || s.Locked != 0
	}
	for i := range groups {
		g := &groups[i]
		var rep float64
		for _, s := range g.members {
			g.votes += s.Votes
			rep += s.reputation
		}
		if g.locked {
			g.members = slices.DeleteFunc(g.members, func(s segment) bool { return s.Locked == 0 })
		}
		g.reputation = rep / float64(len(g.members))
	}
	return groups
}

type storedGroup struct {
	Segments   []record `json:"segments"`
	Votes      int      `json:"votes"`
	Locked     any      `json:"locked"`
	Reputation float64  `json:"reputation"`
}

// Sorted, disjoint ordinary segments each win their own group. Full and POI
// selections can compete across the entire page even without an overlap.
func uncontested(items []segment) bool {
	if len(items) <= 1 {
		return true
	}
	end := math.Inf(-1)
	for i := range items {
		s := &items[i]
		if s.Action == "full" || s.Action == "poi" || s.Times[0] < end {
			return false
		}
		end = s.Times[1]
	}
	return true
}

func (a api) selectPage(ctx context.Context, items []segment, reputations map[string]float64, highLoad bool) []segment {
	var key string
	if a.cacheGroups && cache.FromContext(ctx).Enabled() && !slices.ContainsFunc(items, func(s segment) bool { return s.shadow != 0 }) {
		first := items[0]
		key = cache.FromContext(ctx).GroupsKey(first.video, first.CID, service)
		var stored []storedGroup
		if cachedRead(ctx, key, &stored) {
			out := make([]group, 0, len(stored))
			for _, v := range stored {
				g := group{votes: v.Votes, reputation: v.Reputation}
				for i := range v.Segments {
					x := &v.Segments[i]
					if x.Shadow != 0 || x.Hidden != 0 || x.Votes <= -2 {
						continue
					}
					g.members = append(g.members, x.segment())
					g.locked = g.locked || x.Locked != 0
				}
				if len(g.members) > 0 {
					out = append(out, g)
				}
			}
			return chooseGroups(out)
		}
	} else if uncontested(items) {
		return items
	}
	if !highLoad {
		a.loadReputations(ctx, items, reputations)
		for i, s := range items {
			if rep := reputations[s.user]; rep != 0 {
				items[i].reputation = math.Min(s.reputation, rep)
			}
		}
	}
	groups := buildGroups(items)
	if key != "" {
		stored := make([]storedGroup, 0, len(groups))
		for _, g := range groups {
			locked := 0
			if g.locked {
				locked = 1
			}
			v := storedGroup{Votes: g.votes, Reputation: g.reputation, Locked: locked}
			for _, s := range g.members {
				x := *s.source
				x.Reputation = s.reputation
				v.Segments = append(v.Segments, x)
			}
			stored = append(stored, v)
		}
		cachedWrite(ctx, key, stored, segmentTTL)
	}
	return chooseGroups(groups)
}

func chooseGroups(groups []group) []segment {
	for _, action := range []string{"full", "poi"} {
		if !slices.ContainsFunc(groups, func(g group) bool { return g.members[0].Action == action }) {
			continue
		}
		var matching, other []group
		for _, g := range groups {
			if g.members[0].Action == action {
				matching = append(matching, g)
			} else {
				other = append(other, g)
			}
		}
		if len(matching) > 0 {
			if slices.ContainsFunc(matching, func(g group) bool { return g.locked }) {
				matching = slices.DeleteFunc(matching, func(g group) bool { return !g.locked })
			}
			other = append(other, best(matching, func(g group) float64 { return float64(g.votes) + g.reputation }))
		}
		groups = other
	}
	out := make([]segment, 0, len(groups))
	for _, g := range groups {
		out = append(out, best(g.members, func(s segment) float64 { return float64(s.Votes) + s.reputation }))
	}
	return out
}
