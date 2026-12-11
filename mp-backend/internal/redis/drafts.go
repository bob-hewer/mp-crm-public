package redis

import "mpcrm/internal/drafts"

func (s *Service) NewDraftStore(namespace string) *drafts.RedisStore {
	return drafts.NewRedisStore(s.sessionClient, namespace)
}
