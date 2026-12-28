package config

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// InitNode creates the configuration once. Existing volumes, including those
// created by the previous Compose entrypoint, retain their salt and settings.
func InitNode(path, schemas string) error {
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".node-config-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(object{
		"mode":            "production",
		"globalSalt":      rand.Text(),
		"schemaFolder":    schemas,
		"dbSchema":        filepath.Join(schemas, "_sponsorTimes.db.sql"),
		"privateDBSchema": filepath.Join(schemas, "_private.db.sql"),
	})
	if closeErr := f.Close(); err != nil {
		return err
	} else if closeErr != nil {
		return closeErr
	}
	// Publish a complete file without replacing a concurrent initializer's salt.
	if err := os.Link(f.Name(), path); !errors.Is(err, os.ErrExist) {
		return err
	}
	return nil
}
