// Package storage owns storage assignments, immutable file placement and repair.
package storage

import (
	"context"
	"errors"
	"time"

	"mpcrm/internal/core/jobs"
)

var (
	ErrInvalid   = errors.New("invalid file storage request")
	ErrNotFound  = errors.New("file storage resource not found")
	ErrConflict  = errors.New("file storage resource conflicts with existing data")
	ErrLeaseLost = errors.New("file repair lease lost")
)

// Connection exposes only the identity, label and authorization mode when serialized. List operations
// never load credentials. GetConnection supplies them to the internal adapter factory.
type Connection struct {
	OAuth  bool   `json:"oauth,omitempty"`
	ID     string `json:"id"`
	Name   string `json:"name"`
	Type   string `json:"type"`
	Config Config `json:"-"`
}

type Assignment struct {
	Purpose   string `json:"purpose"`
	PrimaryID string `json:"primaryId"`
	ReplicaID string `json:"replicaId,omitempty"`
}

// File pins the destinations selected at upload, even if an administrator later
// changes an assignment. A Ready bit records a previously verified copy.
type File struct {
	// Empty on existing files and raw transfers. Also persisted in the
	// pending upload receipt so cleanup can locate an interrupted write.
	FolderID     string `json:"folderId,omitempty"` // record UUID stored in the folder marker
	BlobKey      string `json:"blobKey,omitempty"`
	ID           string `json:"id"`
	Purpose      string `json:"purpose"`
	SHA256       string `json:"sha256"`
	Size         int64  `json:"size"`
	PrimaryID    string `json:"primaryId"`
	ReplicaID    string `json:"replicaId,omitempty"`
	PrimaryReady bool   `json:"primaryReady"`
	ReplicaReady bool   `json:"replicaReady"`
}

type Repair struct {
	File     File
	TargetID string
}

// Warning leases the one-hour notification for an active incident. Its token
// can acknowledge only that claim, even after recovery and a subsequent outage.
type Warning struct {
	Purpose, TargetID, Token string
	FirstFailure             time.Time
}

type Incident struct {
	Purpose      string    `json:"purpose"`
	FileID       string    `json:"fileId"`
	TargetID     string    `json:"targetId"`
	FirstFailure time.Time `json:"firstFailure"`

	Warning bool `json:"warning"`
}

// Administration contains the public catalog operations available to a human
// administrator. Adapter credentials are never returned by its read methods.
type Administration interface {
	ListConnections(context.Context) ([]Connection, error)
	CreateConnection(context.Context, string, Config) (Connection, error)
	RotateConnection(context.Context, string, Config) error
	DeleteConnection(context.Context, string) error
	ListAssignments(context.Context) ([]Assignment, error)
	SetAssignment(context.Context, Assignment) error
}

type Repository interface {
	Administration
	GetConnection(context.Context, string) (Connection, error)
	GetAssignment(context.Context, string) (Assignment, error)
	// The bool reports the start of an incident for a (purpose, destination) pair.
	CommitFile(context.Context, File) (bool, error)
	GetFile(context.Context, string) (File, error)
	MarkMissing(context.Context, string, string, string) (bool, error)
	RepairForJob(context.Context, string) (Repair, error)
	CompleteJobRepair(context.Context, jobs.Job, Repair) error
	ClaimWarning(context.Context, time.Time, time.Duration) (Warning, error)
	AcknowledgeWarning(context.Context, Warning) error
	RepairStatus(context.Context, string, string) (int64, bool, error)
	ListIncidents(context.Context) ([]Incident, error)
}
