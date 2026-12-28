package cache

import (
	"context"
	"errors"
	"strings"
)

// Invalidate deletes logical keys and publishes their names for Dragonfly tracking clients.
func (s *Store) Invalidate(ctx context.Context, keys ...string) error {
	if s == nil || s.client == nil || len(keys) == 0 {
		return nil
	}
	physical := append([]string(nil), keys...)
	defer s.memory.invalidate(keys, false)
	if s.compressed {
		for _, key := range keys {
			physical = append(physical, key+".c")
		}
	}
	p := s.client.TxPipeline()
	p.Del(ctx, physical...)
	if s.dragonfly {
		for _, key := range keys {
			p.Publish(ctx, "__redis__:invalidate", key)
		}
	}
	_, err := p.Exec(ctx)
	return err
}

type SegmentTarget struct{ VideoID, CID, HashedVideoID, Service, ReputationUserID string }

// InvalidateSegments accepts an empty CID or "*" to clear every cached group for the video.
func (s *Store) InvalidateSegments(ctx context.Context, target SegmentTarget) error {
	if s == nil || s.client == nil {
		return nil
	}
	service := target.Service
	if service == "" {
		service = "YouTube"
	}
	hash := target.HashedVideoID
	if hash == "" {
		hash = hashVideo(target.VideoID)
	}
	prefix := hash[:min(len(hash), 4)]
	keys := []string{SegmentsKey(target.VideoID, service), SegmentsHashKey(prefix, service), s.LabelsKey(target.VideoID, service), s.LabelsHashKey(prefix, service)}
	if target.ReputationUserID != "" {
		keys = append(keys, "reputation.v1.user."+target.ReputationUserID)
	}
	if target.CID != "" && target.CID != "*" {
		return s.Invalidate(ctx, append(keys, s.GroupsKey(target.VideoID, target.CID, service))...)
	}
	err := s.Invalidate(ctx, keys...)
	escape := strings.NewReplacer(`\`, `\\`, `*`, `\*`, `?`, `\?`, `[`, `\[`)
	pattern := escape.Replace(s.GroupsKey(target.VideoID, "", service)) + "*"
	var cursor uint64
	for {
		matched, next, scanErr := s.client.Scan(ctx, cursor, pattern, 100).Result()
		if scanErr != nil {
			return errors.Join(err, scanErr)
		}
		if s.compressed {
			for i, key := range matched {
				matched[i] = strings.TrimSuffix(key, ".c")
			}
		}
		if delErr := s.Invalidate(ctx, matched...); delErr != nil {
			return errors.Join(err, delErr)
		}
		if next == 0 {
			return err
		}
		cursor = next
	}
}
