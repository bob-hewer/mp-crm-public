package iam

import "errors"

type AdministratorGrant struct {
	Administrator bool  `json:"administrator"`
	ACLRevision   int64 `json:"aclRevision"`
}

var ErrLastAdministrator = errors.New("cannot remove the last active administrator")
