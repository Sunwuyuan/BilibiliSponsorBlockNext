package cid

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestUpstreamPacingAndBudget(t *testing.T) {
	raw := os.Getenv("CID_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires an isolated Redis instance")
	}
	cfg := map[string]any{"redis": map[string]any{"enabled": true, "url": raw}}
	client, err := reportRedis(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	budget := &reportBudget{db: client}
	ctx := context.WithValue(context.Background(), budgetKey{}, budget)
	apiInterval := "cidMigration.bilibili.api.v1"
	client.Del(ctx, cooldownKey, apiInterval)
	defer client.Del(ctx, cooldownKey, apiInterval)
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch calls {
		case 1:
			w.Write([]byte(`{"code":0,"data":[{"cid":456,"page":1,"duration":240}]}`))
		case 2:
			w.Header().Set("Retry-After", "1200")
			w.WriteHeader(429)
		default:
			t.Error("contacted upstream during cooldown")
		}
	}))
	defer server.Close()
	cfg["bilibiliApiURL"] = server.URL
	up := newUpstream(cfg, client)
	pages, err := up.pages(ctx, "BV1234567890")
	if err != nil || len(pages) != 1 || pages[0].CID != "456" || up.bytesRead() == 0 || budget.received != budget.reserved {
		t.Fatalf("bad pagelist %v %v", pages, err)
	}
	if ttl := client.PTTL(ctx, apiInterval).Val(); ttl < 7*time.Second || ttl > 8*time.Second {
		t.Fatal("unexpected pacing interval", ttl)
	}
	client.Del(ctx, apiInterval)
	if _, err = up.pages(ctx, "BV1234567890"); err == nil || err.Error() != "bilibili_rate_limited" {
		t.Fatal(err)
	}
	if ttl := client.PTTL(ctx, cooldownKey).Val(); ttl < 19*time.Minute {
		t.Fatal("lost upstream Retry-After", ttl)
	}
	if err = pace(ctx, "cdn"); err == nil {
		t.Fatal("CDN bypassed shared cooldown")
	}
	if budget.received == budget.reserved {
		t.Fatal("failed transfer refunded")
	}
	budget.reserved = 12 << 20
	if _, err = fetchBilibili(ctx, cfg, server.URL, "api", 512); err == nil || err.Error() != "preview_byte_budget_exceeded" {
		t.Fatal(err)
	}
	if _, err = fetchBilibili(ctx, cfg, "https://example.org/a", "cdn", 123); err == nil || err.Error() != "invalid_preview_host" {
		t.Fatal("accepted disallowed CDN")
	}
}
