package jobs

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
)

type videoPage struct {
	CID      int64
	Page     int
	Part     string
	Duration float64
}
type videoDetail struct {
	Owner   struct{ Mid int64 }
	Title   string
	Pubdate int64
	Pages   []videoPage
}

const missing = `(cid IS NULL OR cid='')`

func refreshCID(ctx context.Context, db *sql.DB, postgres bool, cfg object) error {
	edge := edgePurge{cfg: section(cfg, "cloudflareCache")}
	var store *cache.Store
	if section(cfg, "redis")["enabled"] == true {
		var err error
		store, err = cache.New(cfg)
		if err != nil {
			return err
		}
		defer store.Close()
	}
	client := &http.Client{Timeout: 20 * time.Second}
	last := ""
	first := true
	for {
		// Keyset pagination releases the connection before network calls and updates.
		rows, err := db.QueryContext(ctx, `SELECT "bvID" AS id FROM "portVideo" WHERE "bvID">$1 AND `+missing+` UNION SELECT "videoID" AS id FROM "sponsorTimes" WHERE "videoID">$1 AND `+missing+` ORDER BY id LIMIT 128`, last)
		if err != nil {
			return err
		}
		var ids []string
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			return edge.flush(ctx, true)
		}
		for _, id := range ids {
			if !first {
				timer := time.NewTimer(3 * time.Second)
				select {
				case <-timer.C:
				case <-ctx.Done():
					timer.Stop()
					return ctx.Err()
				}
			}
			first = false
			detail, err := lookup(ctx, client, cfg, id)
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				log.Printf("CID refresh %q: %v", id, err)
				continue
			}
			if err = applyDetail(ctx, db, postgres, id, detail); err != nil {
				return fmt.Errorf("update %s: %w", id, err)
			}
			edge.add(id)
			if err = edge.flush(ctx, false); err != nil {
				log.Printf("CID refresh edge cache: %v", err)
			}
			if store != nil {
				if err = invalidateVideo(ctx, db, store, id); err != nil {
					log.Printf("CID refresh cache %q: %v", id, err)
				}
			}
		}
		last = ids[len(ids)-1]
	}
}

func invalidateVideo(ctx context.Context, db *sql.DB, store *cache.Store, id string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(id)))
	if err := store.Invalidate(ctx, "port.video.v1.videoID."+id, "port.video.v1."+digest[:3], "updatePortSegment:"+id); err != nil {
		return err
	}
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT COALESCE(service,'YouTube') FROM "sponsorTimes" WHERE "videoID"=$1`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var service string
		if err = rows.Scan(&service); err != nil {
			return err
		}
		if err = store.InvalidateSegments(ctx, cache.SegmentTarget{VideoID: id, Service: service, HashedVideoID: digest}); err != nil {
			return err
		}
	}
	return rows.Err()
}

func lookup(ctx context.Context, client *http.Client, cfg object, id string) (videoDetail, error) {
	primary := strings.TrimRight(text(cfg, "bilibiliApiURL"), "/")
	fallback := strings.TrimRight(text(cfg, "bilibiliFallbackApiURL"), "/")
	endpoints := []string{primary}
	if fallback != "" && fallback != primary {
		endpoints = append(endpoints, fallback)
	}
	var err error
	for _, base := range endpoints {
		var detail videoDetail
		detail, err = requestDetail(ctx, client, base, id)
		if err == nil {
			return detail, nil
		}
		if ctx.Err() != nil {
			break
		}
	}
	return videoDetail{}, err
}

func requestDetail(ctx context.Context, client *http.Client, base, id string) (videoDetail, error) {
	var response struct {
		Code *int
		Data videoDetail
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/x/web-interface/view?bvid="+url.QueryEscape(id), nil)
	if err != nil {
		return videoDetail{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return videoDetail{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return videoDetail{}, fmt.Errorf("view API returned %s", resp.Status)
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&response); err != nil {
		return videoDetail{}, err
	}
	if response.Code == nil || *response.Code != 0 || len(response.Data.Pages) == 0 {
		return videoDetail{}, fmt.Errorf("view API returned no video details")
	}
	for _, p := range response.Data.Pages {
		if p.CID <= 0 || p.Duration < 0 {
			return videoDetail{}, fmt.Errorf("invalid video page")
		}
	}
	return response.Data, nil
}

type cidUpdate struct {
	uuid, cid string
	hidden    int
}

func match(pages []videoPage, duration float64, action string, port bool) (cid string, hidden int) {
	if len(pages) == 1 {
		equal := math.Abs(pages[0].Duration-duration) < 2
		if port && !equal {
			return "", 2
		}
		if !port && !equal && duration > 0 && action != "full" {
			hidden = 1
		}
		return strconv.FormatInt(pages[0].CID, 10), hidden
	}
	for _, page := range pages {
		if math.Abs(page.Duration-duration) < 2 {
			if cid != "" {
				return "", 0
			}
			cid = strconv.FormatInt(page.CID, 10)
		}
	}
	return cid, 0
}

func applyDetail(ctx context.Context, db *sql.DB, postgres bool, id string, detail videoDetail) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, p := range detail.Pages {
		_, err = tx.ExecContext(ctx, `INSERT INTO "videoInfo" ("videoID",cid,"channelID",title,part,"partTitile",published) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("videoID",cid) DO NOTHING`, id, strconv.FormatInt(p.CID, 10), strconv.FormatInt(detail.Owner.Mid, 10), detail.Title, p.Page, p.Part, detail.Pubdate)
		if err != nil {
			return err
		}
	}
	for _, port := range []bool{true, false} {
		table := `"sponsorTimes"`
		q := `SELECT "UUID",COALESCE("videoDuration",0),COALESCE("actionType",'') FROM "sponsorTimes" WHERE "videoID"=$1 AND ` + missing
		if port {
			table = `"portVideo"`
			q = `SELECT "UUID",COALESCE("biliDuration",0),'' FROM "portVideo" WHERE "bvID"=$1 AND ` + missing
		}
		if postgres {
			q += " FOR UPDATE"
		}
		rows, err := tx.QueryContext(ctx, q, id)
		if err != nil {
			return err
		}
		var updates []cidUpdate
		for rows.Next() {
			var u cidUpdate
			var duration float64
			var action string
			if err = rows.Scan(&u.uuid, &duration, &action); err != nil {
				rows.Close()
				return err
			}
			u.cid, u.hidden = match(detail.Pages, duration, action, port)
			if u.cid != "" || u.hidden != 0 {
				updates = append(updates, u)
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		for _, u := range updates {
			var stmt string
			var args []any
			switch {
			case u.cid == "":
				stmt = `hidden=$1`
				args = []any{u.hidden, u.uuid}
			case u.hidden == 0:
				stmt = `cid=$1`
				args = []any{u.cid, u.uuid}
			default:
				stmt = `cid=$1,hidden=1`
				args = []any{u.cid, u.uuid}
			}
			if _, err = tx.ExecContext(ctx, `UPDATE `+table+` SET `+stmt+` WHERE "UUID"=$2 AND `+missing, args...); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
