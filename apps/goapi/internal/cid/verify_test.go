package cid

import "testing"

// Same deterministic image generator used in the TypeScript CID preview tests.
func synthetic(seed uint32, duration, interval int, sheet string) Fingerprint {
	p := Fingerprint{Duration: float64(duration), ImageURLs: []string{sheet}}
	for t := 0; t < duration; t += interval {
		state := uint32(t/interval+1)*2654435761 + seed
		pixels := make([]byte, 432)
		for j := range pixels {
			state = state*1664525 + 1013904223
			pixels[j] = byte(state >> 24)
		}
		p.Frames = append(p.Frames, PreviewFrame{float64(t), pixels})
	}
	return p
}

func TestVerifySegments(t *testing.T) {
	old := synthetic(0, 240, 4, "old")
	next := synthetic(0, 240, 4, "new")
	foreign := synthetic(99, 240, 4, "foreign")
	s := Segment{"one", "skip", "sponsor", 60, 179.99}
	check := func(wantStatus, wantScope string) {
		t.Helper()
		got := VerifySegments(old, next, []Segment{s})[0]
		if got.Status != wantStatus || got.Scope != wantScope {
			t.Fatalf("got %+v, want %s/%s", got, wantStatus, wantScope)
		}
	}
	check("accepted", "global")
	for _, i := range []int{29, 30} {
		next.Frames[i] = foreign.Frames[i]
	}
	check("accepted", "semantic")
	s.Category = "padding"
	check("rejected", "global")
	s.Category = "sponsor"
	next.Frames[15].Pixels = old.Frames[14].Pixels
	check("rejected", "global")
	next.ImageURLs = old.ImageURLs
	check("inconclusive", "none")
}

func TestLocalScope(t *testing.T) {
	old := synthetic(0, 600, 5, "old")
	next := synthetic(0, 600, 5, "new")
	foreign := synthetic(7, 600, 5, "foreign")
	for i, f := range next.Frames {
		if f.Time < 120 || f.Time > 380 {
			next.Frames[i] = foreign.Frames[i]
		}
	}
	checks := VerifySegments(old, next, []Segment{{"one", "skip", "", 200, 300}, {"two", "full", "", 0, 0}, {"three", "skip", "", 400, 450}})
	if checks[0].Scope != "local30" || checks[0].Status != "accepted" || checks[1].Status == "accepted" || checks[2].Status == "accepted" {
		t.Fatalf("unexpected checks %+v", checks)
	}
	next.Frames[39] = foreign.Frames[39]
	if result := VerifySegments(old, next, []Segment{{"one", "skip", "", 200, 300}})[0]; result.Status == "accepted" {
		t.Fatalf("boundary edit accepted %+v", result)
	}
}
