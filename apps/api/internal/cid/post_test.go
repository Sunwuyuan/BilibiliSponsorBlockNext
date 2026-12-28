package cid

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"image"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status"
	"github.com/redis/go-redis/v9"
)

type fixtureSource struct {
	pagesRead, previewsRead atomic.Int32
	page                    json.Number
}

func (f *fixtureSource) pages(ctx context.Context, video string) ([]videoPage, error) {
	f.pagesRead.Add(1)
	return []videoPage{{f.page, 1, 240, "part"}}, nil
}
func (f *fixtureSource) fingerprint(ctx context.Context, video, id string, d float64) (Fingerprint, error) {
	f.previewsRead.Add(1)
	return synthetic(0, 240, 4, "https://i0.hdslb.com/"+id+".jpg"), nil
}
func (f *fixtureSource) bytesRead() int { return 4096 }

// Serve the actual videoshot manifest and sheet formats to the production
// transport. Only TLS connections to this test CDN use its certificate.
func serveColdPreview(t *testing.T, f *fixtureSource, cfg map[string]any) {
	const cols, rows = 10, 6
	frames := synthetic(0, 240, 4, "").Frames
	sheet := image.NewRGBA(image.Rect(0, 0, cols*16, rows*9))
	index := []int{0}
	for i, frame := range frames {
		index = append(index, int(frame.Time))
		for y := 0; y < 9; y++ {
			for x := 0; x < 16; x++ {
				to := sheet.PixOffset((i%cols)*16+x, (i/cols)*9+y)
				from := (y*16 + x) * 3
				copy(sheet.Pix[to:to+3], frame.Pixels[from:from+3])
				sheet.Pix[to+3] = 255
			}
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, sheet); err != nil {
		t.Fatal(err)
	}
	cdn := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(data.Bytes()) }))
	t.Cleanup(cdn.Close)
	original := http.DefaultTransport
	transport := original.(*http.Transport).Clone()
	roots := x509.NewCertPool()
	roots.AddCert(cdn.Certificate())
	transport.TLSClientConfig = &tls.Config{RootCAs: roots, ServerName: "example.com", MinVersion: tls.VersionTLS12}
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address == "sheet.hdslb.com:443" {
			address = cdn.Listener.Addr().String()
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	http.DefaultTransport = transport
	t.Cleanup(func() { http.DefaultTransport = original; transport.CloseIdleConnections() })
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body any
		switch r.URL.Path {
		case "/x/player/pagelist":
			f.pagesRead.Add(1)
			body = []videoPage{{f.page, 1, 240, "part"}}
		case "/x/player/videoshot":
			f.previewsRead.Add(1)
			body = map[string]any{"img_x_len": cols, "img_y_len": rows, "img_x_size": 16, "img_y_size": 9, "index": index, "image": []string{"https://sheet.hdslb.com/" + r.URL.Query().Get("cid") + ".png"}}
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": body})
	}))
	t.Cleanup(api.Close)
	cfg["bilibiliApiURL"] = api.URL
}

func TestAuthenticatedReportLifecycle(t *testing.T) {
	raw := os.Getenv("CID_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires an isolated Redis instance")
	}
	dir := t.TempDir()
	db, err := sql.Open("sqlite3", filepath.Join(dir, "public.db")+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(`ATTACH DATABASE ? AS privateDB`, filepath.Join(dir, "private.db")); err != nil {
		t.Fatal(err)
	}
	const video = "BV1234567890"
	if _, err = db.Exec(`CREATE TABLE vipUsers (userID TEXT);CREATE TABLE videoInfo (videoID,cid,channelID,title,part,partTitile,published,UNIQUE(videoID,cid));CREATE TABLE sponsorTimes(UUID,cid,videoID,category,actionType,startTime,endTime,videoDuration,timeSubmitted,portUUID,ytbID,userID,service,hidden,shadowHidden,votes);CREATE TABLE privateDB.sponsorTimes (videoID,cid,hashedIP,timeSubmitted,service);CREATE TABLE cidMigrationLog(id,videoID,oldCid,newCid,migratedAt,duration,algorithm,evidence,segments);INSERT INTO videoInfo VALUES ('BV1234567890','123','channel','title',1,'old',0);INSERT INTO sponsorTimes VALUES ('one','123','BV1234567890','sponsor','skip',60,179.99,240,123456,NULL,NULL,'user','YouTube',0,0,1);INSERT INTO privateDB.sponsorTimes VALUES ('BV1234567890','123','hashed',123456,'YouTube');`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`INSERT INTO vipUsers VALUES (?)`, identity.Hash("vip-secret", 5000)); err != nil {
		t.Fatal(err)
	}
	cfg := map[string]any{"mode": "test", "redis": map[string]any{"enabled": true, "url": raw}, "cidReplacement": map[string]any{"cacheDirectory": filepath.Join(dir, "cache")}}
	store, err := cache.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	source := &fixtureSource{page: "456"}
	mux := http.NewServeMux()
	if os.Getenv("CID_TEST_COLD_PREVIEWS") == "1" {
		serveColdPreview(t, source, cfg)
		Register(mux, db, nil, false, cfg)
	} else {
		register(mux, db, false, cfg, func(map[string]any, *redis.Client) previewSource { return source })
	}
	status.Register(mux, db, nil, false, cfg)
	caps := httptest.NewRecorder()
	mux.ServeHTTP(caps, httptest.NewRequest("GET", "/api/capabilities", nil))
	var capability struct{ CIDReplacement struct{ Reporting bool } }
	if json.Unmarshal(caps.Body.Bytes(), &capability) != nil || !capability.CIDReplacement.Reporting {
		t.Fatalf("missing POST reporting capability: %s", caps.Body.String())
	}
	handler := store.Wrap(mux)
	client, err := reportRedis(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx := context.Background()
	rateKey := "rl:cidReplacement:" + identity.Hash("127.0.0.1", 1)
	client.Del(ctx, rateKey)
	defer client.Del(ctx, rateKey)
	post := func(id, next string, want int) map[string]any {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/cidReplacement", strings.NewReader(`{"videoID":"`+video+`","oldCid":"123","newCid":"`+next+`","userID":"`+id+`"}`))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("status %d, want %d: %s", w.Code, want, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "vip-secret") {
			t.Fatal("private credential in response")
		}
		var out map[string]any
		if want != 429 && json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("non-JSON response %s", w.Body.String())
		}
		return out
	}
	post("ordinary", "456", 403)
	if n := client.Exists(ctx, rateKey).Val(); n != 0 {
		t.Fatal("unauthorized report consumed quota")
	}
	bad := post("vip-secret", "999", 200)
	if bad["reason"] != "new_cid_not_current" {
		t.Fatal(bad)
	}
	post("vip-secret", "999", 200)
	if source.pagesRead.Load() != 1 {
		t.Fatal("negative cache miss")
	}
	key := "cid.videoID." + video
	client.Set(ctx, key, "stale", 0)
	first := post("vip-secret", "456", 200)
	proof, ok := first["evidence"].(map[string]any)
	if first["status"] != "migrated" || !ok || proof["matchRatio"] != 1.0 || source.pagesRead.Load() != 3 || source.previewsRead.Load() != 2 {
		t.Fatalf("failed migration %v", first)
	}
	if client.Exists(ctx, key, workerKey).Val() != 0 {
		t.Fatal("stale cache or lease")
	}
	repeat := post("vip-secret", "456", 200)
	if repeat["migrationId"] != first["migrationId"] || source.pagesRead.Load() != 3 {
		t.Fatal("idempotent retry failed")
	}
	for i := 4; i < 20; i++ {
		post("vip-secret", "456", 200)
	}
	post("vip-secret", "456", 429)
}
