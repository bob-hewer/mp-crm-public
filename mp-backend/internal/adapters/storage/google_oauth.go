package storageadapter

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"maps"
	"net/url"
	"time"

	"golang.org/x/oauth2"
	"mpcrm/internal/core/storage"
)

var _ storage.OAuthProvider = (*GoogleDrive)(nil)

const googleScope = "drive.file"

func (p *GoogleDrive) googleOAuth(redirect string) (*oauth2.Config, error) {
	if p.OAuth == nil {
		return nil, storage.ErrUnavailable
	}
	id, secret, ready := p.OAuth("google")
	if !ready {
		return nil, storage.ErrUnavailable
	}
	return &oauth2.Config{ClientID: id, ClientSecret: secret, RedirectURL: redirect,
		Scopes:   []string{"https://www.googleapis.com/auth/" + googleScope},
		Endpoint: oauth2.Endpoint{AuthURL: "https://accounts.google.com/o/oauth2/v2/auth", TokenURL: googleTokenEndpoint, AuthStyle: oauth2.AuthStyleInParams}}, nil
}

func (p *GoogleDrive) OAuthReady() bool {
	_, err := p.googleOAuth("")
	return err == nil
}

func (p *GoogleDrive) OAuthURL(redirect, state, verifier string) (string, error) {
	client, err := p.googleOAuth(redirect)
	if err != nil {
		return "", err
	}
	return client.AuthCodeURL(state, oauth2.AccessTypeOffline, oauth2.SetAuthURLParam("prompt", "consent select_account"), oauth2.S256ChallengeOption(verifier)), nil
}

func googleOAuthError(err error) error {
	var e *oauth2.RetrieveError
	if errors.As(err, &e) && e.Response != nil && (e.Response.StatusCode == 400 || e.Response.StatusCode == 401 || e.Response.StatusCode == 403) {
		return storage.ErrProviderDenied
	}
	return storage.ErrUnavailable
}

// Only a refresh token and Drive's stable account ID enter the encrypted
// connection. The installation's client pair is resolved on each use.
func (p *GoogleDrive) ExchangeOAuth(ctx context.Context, redirect, code, verifier string) (storage.Config, error) {
	client, err := p.googleOAuth(redirect)
	if err != nil {
		return storage.Config{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	httpClient := providerAPIClient(p.transport)
	token, err := client.Exchange(context.WithValue(ctx, oauth2.HTTPClient, httpClient), code, oauth2.VerifierOption(verifier))
	if err != nil {
		return storage.Config{}, googleOAuthError(err)
	}
	granted, _ := token.Extra("scope").(string)
	if !token.Valid() || token.RefreshToken == "" || granted != "" && granted != client.Scopes[0] {
		return storage.Config{}, storage.ErrProviderDenied
	}
	g := googleClient{oauth: true, client: httpClient, token: token, cache: &p.tokens, key: oauthTokenKey(client, token.RefreshToken)}
	doc, err := g.get(ctx, "https://www.googleapis.com/drive/v3/about", url.Values{"fields": {"user(permissionId)"}})
	if err != nil {
		return storage.Config{}, err
	}
	user, _ := doc["user"].(map[string]any)
	id, _ := user["permissionId"].(string)
	c := storage.Config{Type: p.Type(), OAuth: true, Options: map[string]string{"user_id": id, "refresh_token": token.RefreshToken}}
	if !p.validSetup(c) {
		return storage.Config{}, storage.ErrUnavailable
	}
	if !token.Expiry.IsZero() {
		p.tokens.put(g.key, googleBearer(token))
	}
	return c, nil
}

// Do not retain offline credentials or raw provider responses in the bearer cache.
func googleBearer(token *oauth2.Token) *oauth2.Token {
	return &oauth2.Token{AccessToken: token.AccessToken, TokenType: "Bearer", Expiry: token.Expiry}
}

func oauthTokenKey(client *oauth2.Config, refresh string) googleTokenKey {
	// Invalidate the cache immediately on installation client changes.
	return googleTokenKey{credentials: sha256.Sum256([]byte(client.ClientID + "\x00" + client.ClientSecret + "\x00" + refresh)), scope: googleScope}
}

func (p *GoogleDrive) oauthClient(ctx context.Context, c storage.Config) (googleClient, error) {
	client, err := p.googleOAuth("")
	if err != nil {
		return googleClient{}, err
	}
	refresh := c.Options["refresh_token"]
	key := oauthTokenKey(client, refresh)
	g := googleClient{oauth: true, client: providerAPIClient(p.transport), token: p.tokens.get(key), cache: &p.tokens, key: key}
	if !g.token.Valid() {
		token, err := client.TokenSource(context.WithValue(ctx, oauth2.HTTPClient, g.client), &oauth2.Token{RefreshToken: refresh}).Token()
		if err != nil {
			return googleClient{}, googleOAuthError(err)
		}
		if !token.Valid() {
			return googleClient{}, storage.ErrUnavailable
		}
		g.token = googleBearer(token)
		if !token.Expiry.IsZero() {
			p.tokens.put(key, g.token)
		}
	}
	return g, nil
}

func (p *GoogleDrive) PrepareOAuth(ctx context.Context, c storage.Config, folder string, existing *storage.Config) (storage.Config, error) {
	if !p.validSetup(c) || !c.OAuth {
		return storage.Config{}, storage.ErrInvalid
	}
	if existing != nil {
		if folder != "" || !existing.OAuth || existing.Type != p.Type() || c.Options["user_id"] != existing.Options["user_id"] {
			return storage.Config{}, storage.ErrConflict
		}
		folder = existing.Options["root_folder_id"]
	}
	c.Options = maps.Clone(c.Options)
	c.Options["root_folder_id"] = folder
	if p.Validate(c) != nil {
		return storage.Config{}, storage.ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	g, err := p.oauthClient(ctx, c)
	if err != nil {
		return storage.Config{}, err
	}
	_, err = g.writableParent(ctx, folder)
	return prepared(c, err)
}

// rclone receives only a current bearer in its isolated environment. CRM owns
// refresh and never gives the subprocess a client secret or offline token.
func (p *GoogleDrive) oauthRemote(ctx context.Context, c storage.Config) (remote, error) {
	g, err := p.oauthClient(ctx, c)
	if err != nil {
		return remote{}, err
	}
	raw, err := json.Marshal(g.token)
	if err != nil {
		return remote{}, storage.ErrUnavailable
	}
	return remote{map[string]string{"type": "drive", "token": string(raw), "scope": googleScope, "root_folder_id": c.Options["root_folder_id"], "skip_shortcuts": "true"}, c.Root}, nil
}
