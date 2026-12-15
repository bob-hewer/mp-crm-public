package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

func checkBrowserSheetJobs(t *testing.T, admin, member recordHTTPFixture, wait func(recordHTTPFixture, string, int64)) {
	type object = map[string]any
	const jobsPath = "/api/web/jobs/"
	upload := func(client recordHTTPFixture, action string, opts object, data string, status int, result any) {
		t.Helper()
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		raw, err := json.Marshal(opts)
		if err != nil {
			t.Fatal(err)
		}
		if err = form.WriteField("options", string(raw)); err != nil {
			t.Fatal(err)
		}
		file, err := form.CreateFormFile("file", "book.csv")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(file, data); err != nil {
			t.Fatal(err)
		}
		if err = form.Close(); err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(t.Context(), "POST", client.addr+jobsPath+"imports/"+action, &body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", form.FormDataContentType())
		req.Header.Set("Origin", graphOrigin)
		req.Header.Set("X-CSRF-Token", client.csrf)
		if action == "apply" {
			req.Header.Set("Idempotency-Key", "sheet-import-"+fmt.Sprint(opts["object"]))
		}
		resp, err := client.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		got, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != status {
			t.Fatalf("%s sheet got %d want %d %v %s", action, resp.StatusCode, status, err, got)
		}
		if result != nil {
			if err = json.Unmarshal(got, result); err != nil {
				t.Fatal(err)
			}
		}
	}
	opts := object{"object": "JobSample", "format": "csv", "legacy": true, "batchSize": 1}
	const source = "\ufeffЗаказ;Дата;Код\r\nКнига;16.09.2026;A01\r\nПапка;17.09.2026;A02"
	var preview struct {
		Headers []string
		Columns []struct {
			Column                    int
			SuggestedType, TargetType string
		}
		Matches           struct{ Matched, Missing, Ambiguous int }
		Rows, InvalidRows int
		Digest            string
		Errors            []struct {
			Row         int
			Field, Code string
		}
	}
	upload(member, "preview", opts, source, 403, nil)
	upload(admin, "preview", opts, source, 200, &preview)
	if len(preview.Columns) != 3 || preview.Columns[1].SuggestedType != "date" || preview.Rows != 2 || len(preview.Headers) != 3 || preview.Headers[0] != "Заказ" || preview.Digest != "" {
		t.Fatalf("inspect %+v", preview)
	}
	opts["mapping"] = []object{{"field": "name", "column": 0}, {"field": "ordered", "column": 1, "newField": object{"type": "date", "label": "Дата заказа"}}, {"field": "limited", "column": 2}}
	upload(admin, "preview", opts, source+"toolong", 200, &preview)
	if preview.InvalidRows != 1 || len(preview.Errors) == 0 || preview.Errors[0].Row != 3 || preview.Errors[0].Field != "limited" || preview.Errors[0].Code != "max_length" {
		t.Fatalf("issues %+v", preview)
	}
	var schema records.RecordSchema
	admin.call("GET", admin.recordsPath("JobSample")+"/schema", nil, 200, &schema)
	if _, found := schema.Fields["ordered"]; found {
		t.Fatal("preview published a field")
	}
	upload(admin, "preview", opts, source, 200, &preview)
	if preview.Columns[1].TargetType != "date" || preview.InvalidRows != 0 || len(preview.Digest) != 64 {
		t.Fatalf("preview %+v", preview)
	}
	opts["digest"] = preview.Digest
	upload(admin, "apply", opts, source+"x", 409, nil)
	var created, replayed jobs.Job
	upload(admin, "apply", opts, source, 202, &created)
	wait(admin, created.ID, 2)
	upload(admin, "apply", opts, source, 202, &replayed)
	if created.ID != replayed.ID || replayed.Processed != 2 {
		t.Fatal("replayed import", replayed)
	}
	different := strings.Replace(source, "Книга", "Копия", 1)
	upload(admin, "apply", opts, different, 409, nil)
	sameKey := object{"object": "JobSample", "format": "csv", "mapping": []object{{"field": "name", "column": 0}, {"field": "ordered", "column": 1}, {"field": "limited", "column": 2}}}
	upload(admin, "preview", sameKey, different, 200, &preview)
	sameKey["digest"] = preview.Digest
	upload(admin, "apply", sameKey, different, 409, nil)
	reused := object{"object": "JobSample", "format": "csv", "mapping": []object{{"field": "name", "column": 0}, {"field": "otherDate", "column": 1, "newField": object{"type": "date", "label": "Should never publish"}}}}
	upload(admin, "preview", reused, source, 200, &preview)
	reused["digest"] = preview.Digest
	upload(admin, "apply", reused, source, 409, nil)
	admin.call("GET", admin.recordsPath("JobSample")+"/schema", nil, 200, &schema)
	if _, found := schema.Fields["otherDate"]; found {
		t.Fatal("reused import key published an unrelated field")
	}
	export := object{"object": "JobSample", "format": "xlsx", "batchSize": 1, "columns": []object{{"field": "ordered", "header": "Дата"}, {"field": "name", "header": "Номер"}}, "query": object{"filter": object{"field": "limited", "op": "oneOf", "value": []string{"A01", "A02"}}}}
	var run jobs.Job
	admin.call("POST", jobsPath+"exports/file", export, 202, &run)
	wait(admin, run.ID, 2)
	download := jobsPath + run.ID + "/file"
	member.call("GET", download, nil, 404, nil)
	req, err := http.NewRequestWithContext(t.Context(), "GET", admin.addr+download, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", graphOrigin)
	resp, err := admin.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(resp.Header.Get("Content-Disposition"), ".xlsx") {
		t.Fatal(resp.StatusCode, resp.Header)
	}
	book, err := excelize.OpenReader(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	rows, err := book.GetRows(book.GetSheetName(0))
	if err != nil || len(rows) != 3 || strings.Join(rows[0], ";") != "Дата;Номер" {
		t.Fatal(rows, err)
	}
	for _, row := range rows[1:] {
		pair := strings.Join(row, ";")
		if pair != "2026-09-16;Книга" && pair != "2026-09-17;Папка" {
			t.Fatalf("unexpected cells %q", pair)
		}
	}
	var page struct{ Rows []records.Row }
	admin.call("GET", jobsPath+run.ID+"/result", nil, 200, &page)
	if len(page.Rows) != 1 {
		t.Fatal(page)
	}
	first := page.Rows[0]
	var next struct{ Rows []records.Row }
	admin.call("GET", jobsPath+run.ID+"/result?after=1", nil, 200, &next)
	if len(next.Rows) != 1 {
		t.Fatal(next)
	}
	second := next.Rows[0]
	selected := object{"object": "JobSample", "format": "csv", "ids": []string{second.ID, first.ID}, "columns": []object{{"field": "name", "header": "Заголовок"}}}
	var csvJob jobs.Job
	admin.call("POST", jobsPath+"exports/file", selected, 202, &csvJob)
	wait(admin, csvJob.ID, 2)
	csvReq, err := http.NewRequestWithContext(t.Context(), "GET", admin.addr+jobsPath+csvJob.ID+"/file", nil)
	if err != nil {
		t.Fatal(err)
	}
	csvReq.Header.Set("Origin", graphOrigin)
	csvResp, err := admin.client.Do(csvReq)
	if err != nil {
		t.Fatal(err)
	}
	defer csvResp.Body.Close()
	data, err := io.ReadAll(csvResp.Body)
	if err != nil || csvResp.StatusCode != 200 || string(data) != fmt.Sprintf("\ufeffЗаголовок\r\n%s\r\n%s\r\n", second.Values["name"], first.Values["name"]) {
		t.Fatal(csvResp.StatusCode, string(data), err)
	}
	var sel records.Selection
	admin.call("POST", admin.recordsPath("JobSample")+"/selections", object{"filter": object{"op": "eq", "field": "limited", "value": "A02"}}, 201, &sel)
	delete(selected, "ids")
	selected["token"] = sel.Token
	keyed := admin
	keyed.idempotencyKey = "sheet-selection"
	keyed.call("POST", jobsPath+"exports/file", selected, 202, &csvJob)
	wait(admin, csvJob.ID, 1)
	keyed.call("POST", jobsPath+"exports/file", selected, 202, &replayed)
	if replayed.ID != csvJob.ID {
		t.Fatal("token replay changed job")
	}
	admin.call("POST", jobsPath+"exports/file", selected, 404, nil)
	const manager = "/api/web/admin/metadata"
	var published struct{ Revision string }
	admin.call("GET", manager, nil, 200, &published)
	admin.call("POST", manager, object{"revision": published.Revision, "objects": map[string]json.RawMessage{"SheetOrder": json.RawMessage(`{"fields":{"buyer":{"type":"relation"},"salesperson":{"type":"relation"},"markers":{"type":"relation_many"}},"relations":{"buyer":{"targets":["JobSample"]},"salesperson":{"targets":["User"]},"markers":{"targets":["JobSample"]}}}`)}}, 200, nil)
	opts = object{"object": "SheetOrder", "legacy": true, "format": "xlsx", "mapping": []object{{"field": "name", "column": 0}, {"field": "buyer", "column": 1}, {"field": "salesperson", "column": 2}, {"field": "markers", "column": 3}}}
	legacy := excelize.NewFile()
	defer legacy.Close()
	for i, cells := range [][]any{{"Дата", "Клиент", "Ответственный", "Метки"}, {"Заказ", "Книга", "jobs-reader@example.com", `["Книга","Папка"]`}} {
		if err := legacy.SetSheetRow("Sheet1", fmt.Sprintf("A%d", i+1), &cells); err != nil {
			t.Fatal(err)
		}
	}
	legacyData, err := legacy.WriteToBuffer()
	if err != nil {
		t.Fatal(err)
	}
	upload(admin, "preview", opts, legacyData.String(), 200, &preview)
	if preview.Matches.Matched != 4 || preview.InvalidRows != 0 || len(preview.Digest) != 64 {
		t.Fatal("legacy label resolution", preview)
	}
	opts["digest"] = preview.Digest
	upload(admin, "apply", opts, legacyData.String(), 202, &created)
	wait(admin, created.ID, 1)
	var linked struct{ Rows []records.Row }
	admin.call("POST", jobsPath+"exports", object{"object": "SheetOrder"}, 202, &run)
	wait(admin, run.ID, 1)
	admin.call("GET", jobsPath+run.ID+"/result", nil, 200, &linked)
	if len(linked.Rows) != 1 || linked.Rows[0].Values["buyerName"] != "Книга" || linked.Rows[0].Values["salespersonId"] == nil || len(linked.Rows[0].Values["markers"].([]any)) != 2 {
		t.Fatal(linked)
	}
	admin.call("POST", admin.recordsPath("JobSample"), object{"values": object{"name": "Книга"}}, 201, nil)
	delete(opts, "digest")
	upload(admin, "preview", opts, legacyData.String(), 200, &preview)
	if preview.Matches.Ambiguous != 2 || preview.InvalidRows != 1 {
		t.Fatal("ambiguous resolution", preview)
	}

	admin.call("PATCH", admin.recordsPath("JobSample")+"/"+first.ID, object{"version": first.Version, "values": object{"name": "changed"}}, 200, nil)
	admin.call("GET", download, nil, 409, nil)
}
