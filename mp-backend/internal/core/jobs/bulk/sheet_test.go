package bulk

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	"golang.org/x/text/encoding/charmap"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

func readSheetFixture(t *testing.T, data []byte, opts SheetInput) ([][]string, error) {
	t.Helper()
	var rows [][]string
	err := readSheet(t.Context(), bytes.NewReader(data), &opts, func(row []string) error { rows = append(rows, row); return nil })
	return rows, err
}

// The old CSV writer cannot distinguish a text apostrophe from a formula escape.
func TestLegacySheetCSV(t *testing.T) {
	raw := "Имя;Примечание\r\nАртист;\"Кавычки \"\";\"\", новая\nстрока\"\r\nБета;Ёж\r\n\"'+7999\";\"'@ник\"\r\n'+123;\"'=SUM(A1)\""
	cp, err := charmap.Windows1251.NewEncoder().Bytes([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{[]byte("\ufeff" + raw), cp} {
		rows, err := readSheetFixture(t, data, SheetInput{Format: "csv", Legacy: true})
		want := [][]string{{"Имя", "Примечание"}, {"Артист", "Кавычки \";\", новая\nстрока"}, {"Бета", "Ёж"}, {"'+7999", "'@ник"}, {"'+123", "'=SUM(A1)"}}
		if err != nil || !reflect.DeepEqual(rows, want) {
			t.Fatalf("rows %#v: %v", rows, err)
		}
	}
	if _, err := readSheetFixture(t, cp, SheetInput{Format: "csv"}); !errors.Is(err, jobs.ErrInvalid) {
		t.Fatal("unexpected legacy decoding", err)
	}
}

func TestSheetExcelAndCellSafety(t *testing.T) {
	for _, format := range []string{"csv", "xlsx"} {
		var buf bytes.Buffer
		err := writeSheet(&buf, format, func(add func([]string) error) error {
			if err := add([]string{"Заголовок", "Примечание"}); err != nil {
				return err
			}
			return add([]string{"=SUM(A1)", "900719925474099100.123000"})
		})
		if err != nil {
			t.Fatal(err)
		}
		rows, err := readSheetFixture(t, buf.Bytes(), SheetInput{Format: format})
		first := "=SUM(A1)"
		if format == "csv" {
			first = "'" + first
		}
		if err != nil || len(rows) != 2 || rows[1][0] != first || rows[1][1] != "900719925474099100.123000" {
			t.Fatalf("rows %#v: %v", rows, err)
		}
		if format == "xlsx" {
			f, err := excelize.OpenReader(bytes.NewReader(buf.Bytes()))
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			if formula, err := f.GetCellFormula("Sheet1", "A2"); err != nil || formula != "" {
				t.Fatal(formula, err)
			}
		}
	}
}

func TestSheetInputBounds(t *testing.T) {
	for _, data := range []string{"", "a;;c\nx;y;z", "one;two\n1;2;3", "id;warning\n1;bad\x00cell", "id;warning\n\"unterminated", "PK\x03\x04"} {
		if _, err := readSheetFixture(t, []byte(data), SheetInput{Format: "csv"}); !errors.Is(err, jobs.ErrInvalid) {
			t.Errorf("accepted %q: %v", data, err)
		}
	}
	if _, err := readSheetFixture(t, []byte("header\nnot excel"), SheetInput{Format: "xlsx"}); !errors.Is(err, jobs.ErrInvalid) {
		t.Fatal(err)
	}
	if err := writeSheet(io.Discard, "xlsx", func(add func([]string) error) error { return add([]string{strings.Repeat("x", 32768)}) }); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
}

type chunkWriter struct {
	max   int
	total int
}

func (w *chunkWriter) Write(p []byte) (int, error) {
	w.max = max(w.max, len(p))
	w.total += len(p)
	return len(p), nil
}

func TestSheetExcelWritesBoundedChunks(t *testing.T) {
	var w chunkWriter
	err := writeSheet(&w, "xlsx", func(add func([]string) error) error {
		for range 5000 {
			if err := add([]string{rand.Text()}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil || w.total < 64<<10 || w.max == w.total {
		t.Fatal("buffered entire workbook", w, err)
	}
}

func TestSheetExcelRequiresFormulaResult(t *testing.T) {
	book := excelize.NewFile()
	defer book.Close()
	if err := book.SetCellStr("Sheet1", "A1", "Result"); err != nil {
		t.Fatal(err)
	}
	if err := book.SetCellFormula("Sheet1", "A2", "=ABS(-2)"); err != nil {
		t.Fatal(err)
	}
	data, err := book.WriteToBuffer()
	if err != nil {
		t.Fatal(err)
	}
	if rows, err := readSheetFixture(t, data.Bytes(), SheetInput{Format: "xlsx", Legacy: true}); !errors.Is(err, jobs.ErrInvalid) {
		t.Fatal("lost formula", rows, err)
	}
}

func TestSheetPreviewCountsOmittedReasonsAcrossPages(t *testing.T) {
	report := SheetPreview{}
	plan := sheetPlan{
		input:   SheetInput{Object: "Album"},
		preview: &report,
		schema:  records.RecordSchema{Fields: map[string]records.FieldDescription{"title": {}}},
		check: func(_ context.Context, rows []map[string]any) ([]error, error) {
			issues := make([]error, len(rows))
			for i := range issues {
				issues[i] = errors.Join(&records.FieldError{Field: "title", Code: "required"}, &records.FieldError{Field: "title", Code: "invalid_value"})
			}
			return issues, nil
		},
	}
	for _, count := range []int{9, 3} {
		if err := plan.page(t.Context(), make([][]string, count)); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct{ Diagnostic diagnostics.Event }
	if err = json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	d := decoded.Diagnostic
	if report.InvalidRows != 12 || len(report.Errors) != 20 || d.EventID == "" || !d.Truncated || d.Additional != 4 || len(d.Reasons) != 20 || d.Reasons[19].Row != 11 || d.Reasons[19].Target.ObjectKey != "Album" {
		t.Fatalf("rows=%d errors=%d event=%+v", report.InvalidRows, len(report.Errors), d)
	}
}
