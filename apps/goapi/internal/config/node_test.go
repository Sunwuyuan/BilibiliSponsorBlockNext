package config

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestInitNode(t *testing.T) {
	const schemas = "/usr/src/app/databases"
	for _, key := range []string{"mode", "globalSalt", "schemaFolder", "dbSchema", "privateDBSchema"} {
		t.Setenv(key, "")
	}
	var previous string
	for range 2 {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := InitNode(path, schemas); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatal(info, err)
		}
		cfg, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		salt, _ := cfg["globalSalt"].(string)
		if salt == "" || salt == previous {
			t.Fatal("each node needs its own non-empty salt")
		}
		previous = salt
		if cfg["mode"] != "production" || cfg["schemaFolder"] != schemas || cfg["dbSchema"] != schemas+"/_sponsorTimes.db.sql" || cfg["privateDBSchema"] != schemas+"/_private.db.sql" {
			t.Fatal("node must use production mode and the image's SQL migrations")
		}
	}
}

func TestInitNodePreservesExistingConfig(t *testing.T) {
	for _, original := range []string{`{"mode":"production","globalSalt":"old-salt","port":8080}`, `{"broken":`} {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(original), 0600); err != nil {
			t.Fatal(err)
		}
		if err := InitNode(path, "schemas"); err != nil {
			t.Fatal(err)
		}
		if b, err := os.ReadFile(path); err != nil || string(b) != original {
			t.Fatal("existing configuration changed", err)
		}
	}
}

func TestConcurrentInitNode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	var wg sync.WaitGroup
	configs := make([]string, 8)
	for i := range configs {
		wg.Go(func() {
			if err := InitNode(path, "schemas"); err != nil {
				t.Error(err)
				return
			}
			b, err := os.ReadFile(path)
			if err != nil {
				t.Error(err)
			}
			configs[i] = string(b)
		})
	}
	wg.Wait()
	for _, cfg := range configs {
		if cfg == "" || cfg != configs[0] {
			t.Fatal("initializers observed different configurations")
		}
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatal("temporary configuration left behind", err)
	}
}
