package cid

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCachedFingerprint(t *testing.T) {
	dir := t.TempDir()
	const video = "BV1234567890"
	const id = "123"
	name := filepath.Join(dir, fmt.Sprintf("%x.json", sha256.Sum256([]byte("cidMigration.preview.bili-preview-v2-lanczos."+video+"."+id))))
	expiry := time.Now().Add(time.Hour)
	p := synthetic(0, 240, 4, "https://i0.hdslb.com/old.jpg")
	raw, err := json.Marshal(map[string]any{"expiresAt": expiry.UnixMilli(), "value": p})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(name, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(name, expiry, expiry); err != nil {
		t.Fatal(err)
	}
	if got, ok := CachedFingerprint(dir, video, id, 240); !ok || len(got.Frames) != len(p.Frames) {
		t.Fatal("missing valid fingerprint")
	}
	if _, ok := CachedFingerprint(dir, video, id, 241); ok {
		t.Fatal("accepted mismatched duration")
	}
	if err = os.Rename(name, name+".target"); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(name+".target", name); err != nil {
		t.Fatal(err)
	}
	if _, ok := CachedFingerprint(dir, video, id, 240); ok {
		t.Fatal("followed cache symlink")
	}
}

func TestDiskCacheRetention(t *testing.T) {
	c := diskCache{t.TempDir(), 1 << 20, 2}
	other := filepath.Join(c.dir, "unrelated.json")
	if err := os.WriteFile(other, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	c.set("a", 1, time.Minute)
	c.set("b", 2, time.Hour)
	c.set("c", 3, time.Hour)
	if cachedValue(c.dir, "a") != nil || string(cachedValue(c.dir, "b")) != "2" {
		t.Fatal("oldest expiry should be pruned first")
	}
	name := filepath.Join(c.dir, fmt.Sprintf("%x.json", sha256.Sum256([]byte("b"))))
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(name, old, old); err != nil {
		t.Fatal(err)
	}
	c.start()
	if _, err := os.Stat(name); !os.IsNotExist(err) {
		t.Fatal("expired entry retained")
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatal("unrelated file removed", err)
	}
}
