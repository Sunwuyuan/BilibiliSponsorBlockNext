package jobs

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// S3 and R2 support a path-style, Signature Version 4 single-object PUT.
func uploadDump(ctx context.Context, path string, cfg object) error {
	endpoint, err := url.Parse(text(cfg, "endpoint"))
	if err != nil {
		return err
	}
	bucket, region, key, secret := text(cfg, "bucket"), text(cfg, "region"), text(cfg, "accessKeyId"), text(cfg, "secretAccessKey")
	if region == "" || key == "" || secret == "" || bucket == "" || endpoint.Host == "" || endpoint.RawQuery != "" || endpoint.User != nil {
		return fmt.Errorf("incomplete S3 endpoint or credentials")
	}
	endpoint = endpoint.JoinPath(bucket, text(cfg, "path"), "database.zip")
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	digest := sha256.New()
	buf := make([]byte, 128*1024)
	var length int64
	for {
		if err = ctx.Err(); err != nil {
			return err
		}
		n, err := file.Read(buf)
		digest.Write(buf[:n])
		length += int64(n)
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint.String(), file)
	if err != nil {
		return err
	}
	req.ContentLength = length
	stamp := time.Now().UTC().Format("20060102T150405Z")
	day := stamp[:8]
	payload := hex.EncodeToString(digest.Sum(nil))
	headers := "host;x-amz-content-sha256;x-amz-date"
	// AWS URI encoding only leaves unreserved characters and path separators literal.
	var escaped strings.Builder
	for _, b := range []byte(endpoint.Path) {
		if b == '/' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.ContainsRune("-._~", rune(b)) {
			escaped.WriteByte(b)
		} else {
			fmt.Fprintf(&escaped, "%%%02X", b)
		}
	}
	req.URL.RawPath = escaped.String()
	canonical := fmt.Sprintf("PUT\n%s\n\nhost:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n\n%s\n%s", escaped.String(), endpoint.Host, payload, stamp, headers, payload)
	scope := day + "/" + region + "/s3/aws4_request"
	toSign := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%x", stamp, scope, sha256.Sum256([]byte(canonical)))
	sig := []byte("AWS4" + secret)
	for _, s := range []string{day, region, "s3", "aws4_request", toSign} {
		m := hmac.New(sha256.New, sig)
		m.Write([]byte(s))
		sig = m.Sum(nil)
	}
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%x", key, scope, headers, sig))
	req.Header.Set("x-amz-content-sha256", payload)
	req.Header.Set("x-amz-date", stamp)
	req.Header.Set("Content-Type", "application/zip")
	client := http.Client{Timeout: 30 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("S3 upload returned %s", resp.Status)
	}
	return nil
}
