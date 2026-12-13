package mutations

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestModerationFallback(t *testing.T) {
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) }))
	defer broken.Close()
	cfg := map[string]any{"usernameModerationApiURL": broken.URL, "usernameModerationApiModel": "test"}
	m := newModerator(cfg)
	if ok, err := m.check(context.Background(), "nickname"); ok || err == nil {
		t.Fatal("unavailable configured moderator allowed a name")
	}
	cfg["ContentCheckApiKey"] = "test-id"
	cfg["ContentCheckApiSecret"] = "test-key"
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		signature := r.PostForm.Get("Signature")
		r.PostForm.Del("Signature")
		canonical := strings.ReplaceAll(r.PostForm.Encode(), "+", "%20")
		mac := hmac.New(sha1.New, []byte("test-key&"))
		mac.Write([]byte("POST&%2F&" + url.QueryEscape(canonical)))
		if signature != base64.StdEncoding.EncodeToString(mac.Sum(nil)) || r.PostForm.Get("Service") != "nickname_detection" {
			t.Error("unexpected moderation signature or service")
		}
		var name struct{ Content string }
		if err := json.Unmarshal([]byte(r.PostForm.Get("ServiceParameters")), &name); err != nil || name.Content != "昵称 +" {
			t.Error("nickname payload mismatch")
		}
		w.Write([]byte(`{"Code":200,"Data":{"labels":"blocked"}}`))
	}))
	defer fallback.Close()
	m.fallbackURL = fallback.URL
	if ok, err := m.check(context.Background(), "昵称 +"); err != nil || ok {
		t.Fatalf("fallback allowed %v err %v", ok, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := m.check(ctx, "next"); err != context.DeadlineExceeded {
		t.Fatalf("expected fallback queue pacing, got %v", err)
	}
}
