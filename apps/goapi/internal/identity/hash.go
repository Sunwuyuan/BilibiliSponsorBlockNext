package identity

import (
	"crypto/sha256"
	"encoding/hex"
)

// Hash applies the original API's iterated SHA-256 over lowercase hex so IDs
// match the public and private tables written by existing deployments.
func Hash(value string, rounds int) string {
	if rounds <= 0 {
		return ""
	}
	digest := sha256.Sum256([]byte(value))
	var encoded [sha256.Size * 2]byte
	hex.Encode(encoded[:], digest[:])
	for i := 1; i < rounds; i++ {
		digest = sha256.Sum256(encoded[:])
		hex.Encode(encoded[:], digest[:])
	}
	return string(encoded[:])
}
