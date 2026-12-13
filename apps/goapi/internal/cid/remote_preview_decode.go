package cid

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

var invalidSheet = errors.New("invalid_preview_image")

// Limit the loaders before libvips opens the file, including animated PNG/WebP.
func previewFormat(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte{0xff, 0xd8, 0xff}):
		return "jpeg"
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		for p := 8; p+12 <= len(data); {
			size := int64(binary.BigEndian.Uint32(data[p:]))
			if size > int64(len(data)-p-12) {
				return ""
			}
			switch string(data[p+4 : p+8]) {
			case "acTL":
				return ""
			case "IEND":
				return "png"
			}
			p += int(size) + 12
		}
		return ""
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		for p := 12; p+8 <= len(data); {
			size := int64(binary.LittleEndian.Uint32(data[p+4:]))
			if size > int64(len(data)-p-8) {
				return ""
			}
			switch string(data[p : p+4]) {
			case "ANIM", "ANMF":
				return ""
			case "VP8X":
				if size < 1 || data[p+8]&2 != 0 {
					return ""
				}
			}
			p += 8 + int(size+size%2)
		}
		return "webp"
	default:
		return ""
	}
}

// Sharp uses a DCT shrink on JPEG load, followed by a Lanczos3 resize. Its
// choice differs from libvips thumbnail's automatic JPEG preshrink.
func previewJPEGShrink(width, height int) int {
	ratio := math.Min(float64(width)/16, float64(height)/9)
	for _, factor := range []int{8, 4, 2} {
		if ratio >= float64(factor) {
			if int(ratio) == factor {
				return factor / 2
			}
			return factor
		}
	}
	return 1
}

func decodePreviewSheet(ctx context.Context, data []byte, layout previewLayout) ([]byte, error) {
	if len(data) > 4<<20 {
		return nil, errors.New("preview_byte_budget_exceeded")
	}
	format := previewFormat(data)
	if format == "" {
		return nil, invalidSheet
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "cid-sheet-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	input := "sheet." + format
	if err := os.WriteFile(dir+"/"+input, data, 0600); err != nil {
		return nil, err
	}
	command := func(name string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, name, args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "VIPS_CONCURRENCY=1")
		return cmd
	}
	header, err := command("vipsheader", input).Output()
	if errors.Is(err, exec.ErrNotFound) {
		return nil, errors.New("preview_decoder_unavailable")
	}
	if err != nil {
		return nil, invalidSheet
	}
	var w, h, bands int
	var sampleFormat string
	if _, err = fmt.Sscanf(string(header), input+": %dx%d %s %d", &w, &h, &sampleFormat, &bands); err != nil || w != layout.Cols*layout.Width || h != layout.Rows*layout.Height {
		return nil, invalidSheet
	}
	run := func(args ...string) error {
		// libvips 8.14's vectorised shrink rounds differently from newer
		// libvips. The scalar path keeps cached pixels stable across versions.
		args = append(args, "--vips-novector")
		if err := command("vips", args...).Run(); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, exec.ErrNotFound) {
				return errors.New("preview_decoder_unavailable")
			}
			return invalidSheet
		}
		return nil
	}
	if format == "jpeg" {
		if err := run("jpegload", input, "source.v", "--shrink", strconv.Itoa(previewJPEGShrink(layout.Width, layout.Height)), "--fail-on", "warning"); err != nil {
			return nil, err
		}
		input = "source.v"
	}
	if format == "webp" {
		scale := math.Min(1, math.Max(16/float64(layout.Width), 9/float64(layout.Height)))
		if err := run("webpload", input, "source.v", "--scale", strconv.FormatFloat(scale, 'g', -1, 64), "--fail-on", "warning"); err != nil {
			return nil, err
		}
		input = "source.v"
	}
	targetW, targetH := layout.Cols*16, layout.Rows*9
	// A preshrunk WebP can still need a resize on just one axis.
	if format == "webp" {
		decoded, err := command("vipsheader", input).Output()
		if err != nil {
			return nil, invalidSheet
		}
		if _, err = fmt.Sscanf(string(decoded), input+": %dx%d %s %d", &w, &h, &sampleFormat, &bands); err != nil {
			return nil, invalidSheet
		}
	}
	// Sharp casts premultiplied samples back to their original depth on both
	// sides of Lanczos filtering. thumbnail's alpha rounding varies by version.
	if format != "jpeg" && (bands == 2 || bands == 4) && (w != targetW || h != targetH) {
		depth := strings.TrimSuffix(sampleFormat, ",")
		if depth != "uchar" && depth != "ushort" {
			return nil, invalidSheet
		}
		for _, op := range [][]string{
			{"premultiply", input + "[fail-on=warning]", "alpha.v"}, {"cast", "alpha.v", "rounded.v", depth},
			{"resize", "rounded.v", "resized.v", strconv.FormatFloat(float64(targetW)/float64(w), 'g', -1, 64), "--vscale", strconv.FormatFloat(float64(targetH)/float64(h), 'g', -1, 64), "--kernel", "lanczos3"},
			{"unpremultiply", "resized.v", "straight.v"}, {"cast", "straight.v", "final.v", depth},
		} {
			if err := run(op...); err != nil {
				return nil, err
			}
		}
		input = "final.v"
	}
	if err := run("thumbnail", input, "scaled.v", strconv.Itoa(targetW), "--height", strconv.Itoa(targetH), "--size", "force", "--no-rotate", "--fail-on", "warning"); err != nil {
		return nil, err
	}
	if err := run("colourspace", "scaled.v", "srgb.v", "srgb"); err != nil {
		return nil, err
	}
	if err := run("extract_band", "srgb.v", "pixels.raw", "0", "--n", "3"); err != nil {
		return nil, err
	}
	f, err := os.Open(dir + "/pixels.raw")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	expected := layout.Cols * layout.Rows * 432
	rgb, err := io.ReadAll(io.LimitReader(f, int64(expected)+1))
	if err != nil || len(rgb) != expected {
		return nil, errors.New("invalid_preview_channels")
	}
	return rgb, nil
}
