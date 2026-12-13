package postgres

import (
	"fmt"
	"testing"

	"mpcrm/internal/core/metadata"
)

func TestPageAccessReusesOnlyMatchingRowScopes(t *testing.T) {
	fields := []string{"name", "price", "customer"}
	attrs := map[string][]metadata.Attribute{
		"name":     {{Key: "name"}},
		"price":    {{Key: "priceValue"}, {Key: "priceCurrency"}},
		"customer": {{Key: "customerId"}, {Key: "customerName"}},
	}
	d := metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
		{Action: "read", Scope: "all", Fields: []string{"name", "customer"}, AttributeAccess: map[string]metadata.AccessLevel{"customerId": metadata.AccessOwn}},
		{Action: "read", Scope: "group", Fields: []string{"price"}, AttributeAccess: map[string]metadata.AccessLevel{"priceValue": metadata.AccessOwn}},
		{
			Action: "read", Scope: "all",
			FieldAccess:     map[string]metadata.AccessLevel{"price": metadata.AccessNone, "customer": metadata.AccessNone},
			AttributeAccess: map[string]metadata.AccessLevel{"priceValue": metadata.AccessAll, "customerId": metadata.AccessAll},
		},
		{Action: "update", Scope: "all"},
	}}}
	const owner = metadata.ScopeAll | metadata.ScopeOwn
	const group = metadata.ScopeAll | metadata.ScopeGroup
	rows := []recordPageRow{
		{scopes: owner}, {scopes: group}, {scopes: metadata.ScopeAll}, {scopes: metadata.AnyScope}, {},
		{scopes: group}, {scopes: owner}, {}, {scopes: metadata.AnyScope},
	}
	for _, caller := range []metadata.RecordAccess{d, {Admin: true}, {}} {
		page := newPageReadAccess(&caller, rows, fields, attrs)
		for _, row := range rows {
			read := &page[row.scopes]
			wantCached := !caller.Admin && row.scopes != metadata.ScopeAll
			if (read.fields != nil) != wantCached {
				t.Fatalf("admin=%v scopes=%d: expected cached=%v", caller.Admin, row.scopes, wantCached)
			}
			if wantCached && (read.value("price", "customerId") || read.value("", "missing")) {
				t.Fatal("cached projection accepted a key outside its field")
			}
			for i, field := range fields {
				if read.field(i, field) != caller.Permits("read", row.scopes, field) {
					t.Errorf("admin=%v scopes=%d field=%s", caller.Admin, row.scopes, field)
				}
				for _, a := range attrs[field] {
					if read.value(field, a.Key) != caller.PermitsValue("read", row.scopes, field, a.Key) {
						t.Errorf("admin=%v scopes=%d field=%s attribute=%s", caller.Admin, row.scopes, field, a.Key)
					}
				}
			}
		}
	}
}

// Measure only the ACL work in a page projection, including its setup.
func BenchmarkPageReadAccess(b *testing.B) {
	for _, tc := range []struct {
		rows, width int
		admin       bool
	}{{1, 100, false}, {200, 1, false}, {200, 10, false}, {200, 100, false}, {200, 100, true}} {
		b.Run(fmt.Sprintf("%dx%d/admin=%v", tc.rows, tc.width, tc.admin), func(b *testing.B) {
			fields := make([]string, tc.width)
			attrs := make(map[string][]metadata.Attribute)
			for i := range fields {
				key := fmt.Sprintf("field%d", i)
				fields[i] = key
				attrs[key] = []metadata.Attribute{{Key: key}}
			}
			rows := make([]recordPageRow, tc.rows)
			for i := range rows {
				rows[i].scopes = metadata.ScopeAll
				if i%2 == 0 {
					rows[i].scopes |= metadata.ScopeOwn
				}
			}
			d := metadata.RecordAccess{Admin: tc.admin, ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
				{Action: "read", Scope: "all", Fields: fields, AttributeAccess: map[string]metadata.AccessLevel{"field0": metadata.AccessOwn}},
			}}}
			b.ReportAllocs()
			for b.Loop() {
				page := newPageReadAccess(&d, rows, fields, attrs)
				for i := range rows {
					read := &page[rows[i].scopes]
					for j, field := range fields {
						// ProjectRow checks that a role is visible before emitting its value.
						if read.field(j, field) && read.value(field, field) {
							read.value(field, field)
						}
					}
				}
			}
		})
	}
}
