// Package draftredis supplies a random draft key namespace on a disposable Redis.
package draftredis

import (
	"context"
	"crypto/rand"
	"os"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
)

func Client(t *testing.T) (*goredis.Client, string) {
	t.Helper()
	url := os.Getenv("MPCRM_TEST_DRAFT_REDIS_URL")
	if url == "" {
		t.Skip("set MPCRM_TEST_DRAFT_REDIS_URL to test on disposable Redis")
	}
	cfg, err := goredis.ParseURL(url)
	if err != nil {
		t.Fatal("invalid draft fixture URL")
	}
	c := goredis.NewClient(cfg)
	if err = c.Ping(t.Context()).Err(); err != nil {
		_ = c.Close()
		t.Fatal(err)
	}
	namespace := "drafttest-" + rand.Text()
	t.Cleanup(func() {
		defer c.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		keys, err := c.Keys(ctx, "mpcrm:drafts:v1:"+namespace+":*").Result()
		if err == nil && len(keys) > 0 {
			err = c.Del(ctx, keys...).Err()
		}
		if err != nil {
			t.Error(err)
		}
	})
	return c, namespace
}
