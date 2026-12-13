package cid

import (
	"context"
	"errors"
	"math"
)

// selectSegments checks the immediate replacement and each UUID's original
// CID. load must resolve a server-owned preview for this video and duration.
func selectSegments(ctx context.Context, db queryer, video, old, next string, duration float64, snapshot []candidate, load func(context.Context, string) (Fingerprint, error), proof map[string]any) ([]migratedSegment, []SegmentCheck, error) {
	if !(duration >= 60 && duration <= 7200) {
		return nil, nil, errors.New("unsupported_duration")
	}
	if len(snapshot) > 500 {
		return nil, nil, errors.New("too_many_segments")
	}
	var source []Segment
	byID := map[string]candidate{}
	for _, s := range snapshot {
		if !(s.StartTime >= 0 && s.EndTime >= s.StartTime && s.EndTime <= duration+1) {
			return nil, nil, errors.New("segment_out_of_bounds")
		}
		if s.Ported != 0 || s.CID != old {
			continue
		}
		if !(s.VideoDuration > 0 && math.Abs(s.VideoDuration-duration) < 1) {
			return nil, nil, errors.New("duration_mismatch")
		}
		source = append(source, s.Segment)
		byID[s.UUID] = s
	}
	if len(source) == 0 {
		return nil, nil, errors.New("no_source_segments")
	}
	get := func(id string) (Fingerprint, error) {
		if err := ctx.Err(); err != nil {
			return Fingerprint{}, err
		}
		p, err := load(ctx, id)
		if err != nil {
			return Fingerprint{}, err
		}
		if !(math.Abs(p.Duration-duration) < 1) {
			return Fingerprint{}, errors.New("duration_mismatch")
		}
		return p, nil
	}
	a, err := get(old)
	if err != nil {
		return nil, nil, err
	}
	b, err := get(next)
	if err != nil {
		return nil, nil, err
	}
	checks := verify(a, b, source, proof)
	var selected []migratedSegment
	positions := map[string]int{}
	for i, c := range checks {
		positions[c.UUID] = i
		if c.Status != "accepted" {
			continue
		}
		s := byID[c.UUID]
		selected = append(selected, migratedSegment{s.UUID, old, s.StartTime, s.EndTime, s.Category, s.ActionType, s.VideoDuration, s.TimeSubmitted})
	}
	if len(selected) == 0 {
		return nil, checks, nil
	}
	origins, err := migrationOrigins(ctx, db, video, old, selected)
	if err != nil {
		return nil, nil, err
	}
	groups := map[string][]Segment{}
	var order []string
	for i := range selected {
		s := &selected[i]
		s.Origin = origins[s.UUID]
		if s.Origin == old {
			continue
		}
		if _, ok := groups[s.Origin]; !ok {
			order = append(order, s.Origin)
		}
		groups[s.Origin] = append(groups[s.Origin], byID[s.UUID].Segment)
	}
	if len(order) > 5 {
		return nil, checks, errors.New("too_many_origins")
	}
	var originProofs = []map[string]any{}
	for _, id := range order {
		original, err := get(id)
		if err != nil {
			return nil, checks, err
		}
		var sub map[string]any
		if proof != nil {
			sub = map[string]any{}
			originProofs = append(originProofs, map[string]any{"cid": id, "evidence": sub})
		}
		for _, c := range verify(original, b, groups[id], sub) {
			if c.Status != "accepted" {
				i := positions[c.UUID]
				checks[i].Status = c.Status
				checks[i].Reason = "origin_" + c.Reason
			}
		}
	}
	if proof != nil {
		proof["originChecks"] = originProofs
	}
	verified := selected[:0]
	for _, s := range selected {
		if checks[positions[s.UUID]].Status == "accepted" {
			verified = append(verified, s)
		}
	}
	return verified, checks, nil
}
