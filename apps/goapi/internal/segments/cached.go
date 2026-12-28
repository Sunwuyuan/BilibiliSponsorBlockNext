package segments

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/storage"
)

const service = "YouTube"
const segmentTTL = 300 * time.Second

// Field order and nulls match findSegmentsByHashPrefix. Both implementations
// hash the serialized Redis entry to generate the collection validator.
type record struct {
	Video          string  `json:"videoID,omitempty"`
	CID            string  `json:"cid"`
	Start          float64 `json:"startTime"`
	End            float64 `json:"endTime"`
	Votes          int     `json:"votes"`
	Locked         int     `json:"locked"`
	UUID           string  `json:"UUID"`
	User           string  `json:"userID"`
	Category       string  `json:"category"`
	Action         string  `json:"actionType"`
	Duration       float64 `json:"videoDuration"`
	Hidden         int     `json:"hidden"`
	Reputation     float64 `json:"reputation"`
	Shadow         int     `json:"shadowHidden"`
	Hash           string  `json:"hashedVideoID,omitempty"`
	Submitted      int64   `json:"timeSubmitted"`
	Description    string  `json:"description"`
	Youtube        *string `json:"ytbID"`
	YoutubeSegment *string `json:"ytbSegmentUUID"`
	Port           *string `json:"portUUID"`
}

func (x *record) segment() segment {
	return segment{CID: x.CID, Category: x.Category, Action: x.Action, Times: [2]float64{x.Start, x.End}, UUID: x.UUID, Duration: x.Duration, Locked: x.Locked, Votes: x.Votes, Description: x.Description, video: x.Video, user: x.User, hidden: x.Hidden, shadow: x.Shadow, submitted: x.Submitted, reputation: x.Reputation, source: x}
}

func cachedRead[T any](ctx context.Context, key string, dest *T) bool {
	raw, err := cache.FromContext(ctx).Get(ctx, key)
	return err == nil && json.Unmarshal(raw, dest) == nil
}
func cachedWrite(ctx context.Context, key string, data any, ttl time.Duration) {
	store := cache.FromContext(ctx)
	if !store.Enabled() {
		return
	}
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if e.Encode(data) == nil {
		_ = store.Set(ctx, key, bytes.TrimSuffix(b.Bytes(), []byte("\n")), ttl)
	}
}

func (a api) records(ctx context.Context, video, prefix string, labels bool) ([]record, error) {
	direct := prefix == "" && labels
	key := cache.SegmentsKey(video, service)
	if !direct {
		if prefix == "" {
			prefix = identity.Hash(video, 1)[:4]
		}
		key = cache.SegmentsHashKey(prefix, service)
	}
	var items []record
	if !cachedRead(ctx, key, &items) {
		where, arg := `"videoID"=$1`, video
		if !direct {
			where, arg = `"hashedVideoID" LIKE $1`, prefix[:4]+"%"
		}
		var err error
		items, err = storage.ReadPublic(ctx, a.db, func(ctx context.Context, q storage.ReadQueries) ([]record, error) {
			rows, err := q.QueryContext(ctx, `SELECT "videoID",cid,"startTime","endTime",votes,locked,"UUID","userID",category,"actionType","videoDuration",hidden,reputation,"shadowHidden","hashedVideoID","timeSubmitted",description,"ytbID","ytbSegmentUUID","portUUID" FROM "sponsorTimes" WHERE `+where+` AND service='YouTube' ORDER BY "startTime"`, arg)
			if err != nil {
				return nil, err
			}
			defer rows.Close()
			found := []record{}
			for rows.Next() {
				found = append(found, record{})
				s := &found[len(found)-1]
				if err := rows.Scan(&s.Video, &s.CID, &s.Start, &s.End, &s.Votes, &s.Locked, &s.UUID, &s.User, &s.Category, &s.Action, &s.Duration, &s.Hidden, &s.Reputation, &s.Shadow, &s.Hash, &s.Submitted, &s.Description, &s.Youtube, &s.YoutubeSegment, &s.Port); err != nil {
					return nil, err
				}
				if direct {
					s.Video = ""
					s.Hash = ""
				}
			}
			return found, rows.Err()
		})
		if err != nil {
			return nil, err
		}
		items = a.mergeFederatedRecords(ctx, items, video, prefix, direct)
		cachedWrite(ctx, key, items, segmentTTL)
	}
	filtered := items[:0]
	for _, s := range items {
		if direct {
			s.Video = video
		} else if !strings.HasPrefix(s.Hash, prefix) {
			continue
		}
		filtered = append(filtered, s)
	}
	return filtered, nil
}

func (a api) mergeFederatedRecords(ctx context.Context, local []record, video, prefix string, direct bool) []record {
	var remote []federation.SharedSegment
	var err error
	if direct {
		remote, err = federation.SegmentsByVideo(ctx, a.mux, video)
	} else {
		remote, err = federation.SegmentsByHashPrefix(ctx, a.mux, prefix[:4])
	}
	if err != nil || len(remote) == 0 {
		return local
	}
	seen := make(map[string]bool, len(local))
	for i := range local {
		seen[local[i].UUID] = true
	}
	added := false
	for _, f := range remote {
		if seen[f.UUID] {
			continue
		}
		seen[f.UUID] = true
		rec := record{
			Video:     f.Video,
			CID:       f.CID,
			Start:     f.Start,
			End:       f.End,
			Votes:     f.Votes,
			Duration:  f.Duration,
			UUID:      f.UUID,
			User:      f.User,
			Category:  f.Category,
			Action:    f.Action,
			Hash:      f.VideoHash,
			Submitted: f.SubmittedAt,
		}
		if direct {
			rec.Video = ""
			rec.Hash = ""
		}
		local = append(local, rec)
		added = true
	}
	if added {
		slices.SortStableFunc(local, func(x, y record) int { return cmp.Compare(x.Start, y.Start) })
	}
	return local
}

type videoGroup struct {
	Video    string `json:"videoID"`
	Segments []any  `json:"segments"`
}

// TS stores the label results in an object keyed by videoID. Decode in wire
// order so pagination observes the same sequence on cache hits and misses.
type labelCollection []videoGroup

func (l labelCollection) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, v := range l {
		if i > 0 {
			b.WriteByte(',')
		}
		k, err := json.Marshal(v.Video)
		if err != nil {
			return nil, err
		}
		b.Write(k)
		b.WriteString(`:{"segments":`)
		s, err := json.Marshal(v.Segments)
		if err != nil {
			return nil, err
		}
		b.Write(s)
		b.WriteByte('}')
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}
func (l *labelCollection) UnmarshalJSON(raw []byte) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	token, err := d.Token()
	if err != nil || token != json.Delim('{') {
		return fmt.Errorf("invalid label object")
	}
	var out labelCollection
	for d.More() {
		k, err := d.Token()
		if err != nil {
			return err
		}
		var v videoGroup
		if err = d.Decode(&v); err != nil {
			return err
		}
		v.Video = k.(string)
		out = append(out, v)
	}
	*l = out
	return nil
}

func publicHeaders(w http.ResponseWriter, prefix string) {
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Cloudflare-CDN-Cache-Control", "public, max-age=300, stale-while-revalidate=60")
	w.Header().Set("Cache-Tag", "sb-segments-"+prefix[:4])
}
func setValidator(w http.ResponseWriter, r *http.Request, kind, id string) {
	if q := r.URL.Query(); q.Has("page") || q.Has("pageSize") {
		return
	}
	if tag, err := cache.FromContext(r.Context()).ETag(r.Context(), kind, id, service); err == nil {
		w.Header().Set("ETag", tag)
	}
}
