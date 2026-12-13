// Package identity passes authenticated federation identities between HTTP
// middleware and write handlers. Request parameters are always untrusted.
package identity

import "context"

type federationKey struct{}

func WithFederationUser(ctx context.Context, publicID string) context.Context {
	return context.WithValue(ctx, federationKey{}, publicID)
}

func FederationUser(ctx context.Context) string {
	publicID, _ := ctx.Value(federationKey{}).(string)
	return publicID
}
