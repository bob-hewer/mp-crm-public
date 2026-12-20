package storageadapter

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"golang.org/x/oauth2"
	"mpcrm/internal/core/storage"
)

var _ storage.OAuthProvider = YandexDisk{}

func (p YandexDisk) yandexOAuth(redirect string) (*oauth2.Config, error) {
	if p.OAuth == nil {
		return nil, storage.ErrUnavailable
	}
	id, secret, ready := p.OAuth("yandex")
	if !ready {
		return nil, storage.ErrUnavailable
	}
	return &oauth2.Config{ClientID: id, ClientSecret: secret, RedirectURL: redirect,
		Scopes:   []string{"cloud_api:disk.info", "cloud_api:disk.read", "cloud_api:disk.write"},
		Endpoint: oauth2.Endpoint{AuthURL: "https://oauth.yandex.ru/authorize", TokenURL: "https://oauth.yandex.ru/token", AuthStyle: oauth2.AuthStyleInParams}}, nil
}

func (p YandexDisk) OAuthReady() bool {
	_, err := p.yandexOAuth("")
	return err == nil
}

func (p YandexDisk) OAuthURL(redirect, state, verifier string) (string, error) {
	client, err := p.yandexOAuth(redirect)
	if err != nil {
		return "", err
	}
	return client.AuthCodeURL(state, oauth2.SetAuthURLParam("force_confirm", "yes"), oauth2.S256ChallengeOption(verifier)), nil
}

// Disk accepts its access token directly. The refresh token has the same
// lifetime and is not needed for a new sign-in after expiry or revocation.
func (p YandexDisk) ExchangeOAuth(ctx context.Context, redirect, code, verifier string) (storage.Config, error) {
	client, err := p.yandexOAuth(redirect)
	if err != nil {
		return storage.Config{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	token, err := client.Exchange(context.WithValue(ctx, oauth2.HTTPClient, providerAPIClient(nil)), code, oauth2.VerifierOption(verifier))
	if err != nil {
		return storage.Config{}, providerOAuthError(err)
	}
	if !token.Valid() {
		return storage.Config{}, storage.ErrProviderDenied
	}
	// Yandex can omit the scope when all requested permissions were granted.
	if granted := token.Extra("scope"); granted != nil {
		raw, _ := granted.(string)
		scopes := strings.Fields(raw)
		for _, needed := range client.Scopes {
			if !slices.Contains(scopes, needed) {
				return storage.Config{}, storage.ErrProviderDenied
			}
		}
	}
	c := storage.Config{Type: p.Type(), OAuth: true, Options: map[string]string{"access_token": token.AccessToken}}
	return (diskClient{}).verifyAccount(ctx, c)
}

func (p YandexDisk) PrepareOAuth(ctx context.Context, draft storage.Config, folder string, existing *storage.Config) (storage.Config, error) {
	if !draft.OAuth || draft.Root != "" || p.Validate(draft) != nil || !validDiskRoot(folder) {
		return storage.Config{}, storage.ErrInvalid
	}
	if existing != nil {
		if folder != "" || !existing.OAuth || existing.Type != p.Type() || existing.Options["user_id"] != draft.Options["user_id"] {
			return storage.Config{}, storage.ErrConflict
		}
		folder = existing.Root
	}
	if !p.OAuthReady() {
		return storage.Config{}, storage.ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	d := diskClient{}
	draft.Root = folder
	c, err := d.verifyAccount(ctx, draft)
	if err != nil {
		return storage.Config{}, err
	}
	// A probe may fall back to a readable ancestor. Saving requires the
	// selected directory itself to still exist, even on reauthorization.
	resp, err := d.request(ctx, c, http.MethodGet, "/resources", url.Values{"path": {"disk:/" + folder}, "fields": {"type"}, "limit": {"0"}})
	if err != nil {
		return storage.Config{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return storage.Config{}, diskFolderError(resp)
	}
	doc, err := boundedJSON(resp.Body)
	if err != nil {
		return storage.Config{}, err
	}
	if doc["type"] != "dir" {
		return storage.Config{}, storage.ErrNotFound
	}
	return c, nil
}
