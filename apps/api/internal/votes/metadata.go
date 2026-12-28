package votes

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type page struct {
	CID      json.Number
	Duration float64
}
type videoDetails struct {
	author string
	pages  []page
}

func (d videoDetails) duration(cid string) float64 {
	for _, p := range d.pages {
		if string(p.CID) == cid {
			return p.Duration
		}
	}
	return 0
}
func (h *service) details(ctx context.Context, video string) videoDetails {
	client := http.Client{Timeout: 5 * time.Second}
	for _, key := range []string{"bilibiliApiURL", "bilibiliFallbackApiURL"} {
		base := strings.TrimSpace(text(h.cfg[key]))
		if base == "" {
			continue
		}
		req, err := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(base, "/")+"/x/web-interface/view?bvid="+url.QueryEscape(video), nil)
		if err != nil {
			continue
		}
		res, err := client.Do(req)
		if err != nil {
			continue
		}
		var data struct {
			Code *int
			Data struct {
				Owner struct{ Mid any }
				Pages []page
			}
		}
		decoder := json.NewDecoder(io.LimitReader(res.Body, 4<<20))
		decoder.UseNumber()
		err = decoder.Decode(&data)
		res.Body.Close()
		if res.StatusCode == 200 && err == nil && data.Code != nil && *data.Code == 0 {
			switch mid := data.Data.Owner.Mid.(type) {
			case string:
				return videoDetails{mid, data.Data.Pages}
			case json.Number:
				return videoDetails{mid.String(), data.Data.Pages}
			}
		}
	}
	return videoDetails{}
}
func (t voteTx) hideStale(s segment, d videoDetails) (bool, error) {
	duration := d.duration(s.cid)
	if duration <= 0 {
		return false, nil
	}
	var latest float64
	var submitted int64
	err := t.row(`SELECT "videoDuration","timeSubmitted" FROM "sponsorTimes" WHERE "videoID"=$1 AND service=$2 AND cid=$3 AND hidden=0 AND "shadowHidden"=0 AND "actionType"!='full' AND votes>-2 AND "videoDuration"!=0 ORDER BY "timeSubmitted" DESC LIMIT 1`, s.video, s.service, s.cid).Scan(&latest, &submitted)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if math.Abs(latest-duration) <= 2 {
		return false, nil
	}
	if err = t.exec(`UPDATE "sponsorTimes" SET hidden=1 WHERE "videoID"=$1 AND service=$2 AND cid=$3 AND "timeSubmitted"<=$4 AND hidden=0 AND "shadowHidden"=0 AND "actionType"!='full' AND votes>-2`, s.video, s.service, s.cid, submitted); err != nil {
		return false, err
	}
	for _, cat := range t.categories() {
		q := `DELETE FROM "lockCategories" WHERE "videoID"=$1 AND service=$2 AND category=$3 AND "actionType" IN ('skip','mute') AND (cid=$4`
		if len(d.pages) == 1 {
			q += ` OR cid=''`
		}
		if err = t.exec(q+`)`, s.video, s.service, cat, s.cid); err != nil {
			return false, err
		}
	}
	return true, nil
}
