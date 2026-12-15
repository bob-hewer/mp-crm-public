package redis

func (s *Service) NewDraftStore(namespace string) *DraftStore {
	return NewDraftStore(s.sessionClient, namespace)
}
