package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Homework keeps the .md text in SQLite and media bytes on disk. This test
// walks create -> save -> list -> media upload -> serve -> delete so the two
// storage halves stay in step.
func TestHomeworkRoutes(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "homework-media")
	t.Setenv("HOMEWORK_MEDIA_DIR", dir)
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "hw.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerHomeworkRoutes(mux, db)

	// Create a document with a bit of markdown.
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/homework",
		strings.NewReader(`{"name":"Leçon 1","markdown":"# Bonjour\n\nTexte."}`))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rr, req)
	if rr.Code != 201 {
		t.Fatalf("create: %d %s", rr.Code, rr.Body.String())
	}
	var created struct {
		ID int64 `json:"id"`
	}
	if err = json.Unmarshal(rr.Body.Bytes(), &created); err != nil || created.ID == 0 {
		t.Fatalf("create response: %s %v", rr.Body.String(), err)
	}
	id := strconv.FormatInt(created.ID, 10)

	// Read it back.
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/homework/"+id, nil))
	var doc struct {
		Name     string `json:"name"`
		Markdown string `json:"markdown"`
	}
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &doc) != nil || doc.Markdown != "# Bonjour\n\nTexte." {
		t.Fatalf("read: %d %s", rr.Code, rr.Body.String())
	}

	// Edit: rename + replace text, then confirm both landed.
	rr = httptest.NewRecorder()
	req = httptest.NewRequest("PUT", "/api/homework/"+id,
		strings.NewReader(`{"name":"Leçon 1 bis","markdown":"## Modifié"}`))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rr, req)
	if rr.Code != 200 {
		t.Fatalf("save: %d %s", rr.Code, rr.Body.String())
	}
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/homework/list", nil))
	if rr.Code != 200 || !bytes.Contains(rr.Body.Bytes(), []byte("Leçon 1 bis")) {
		t.Fatalf("list: %d %s", rr.Code, rr.Body.String())
	}

	// Upload a tiny PNG; the response must carry an insertable markdown ref.
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 64))
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	part, err := w.CreateFormFile("file", "photo.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(png); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	rr = httptest.NewRecorder()
	req = httptest.NewRequest("POST", "/api/homework/media", &body)
	req.Header.Set("Content-Type", w.FormDataContentType())
	mux.ServeHTTP(rr, req)
	if rr.Code != 201 {
		t.Fatalf("media upload: %d %s", rr.Code, rr.Body.String())
	}
	var up struct {
		ID       int64  `json:"id"`
		URL      string `json:"url"`
		Kind     string `json:"kind"`
		MIME     string `json:"mime"`
		Markdown string `json:"markdown"`
	}
	if err = json.Unmarshal(rr.Body.Bytes(), &up); err != nil || up.Kind != "image" || up.MIME != "image/png" {
		t.Fatalf("media response: %s %v", rr.Body.String(), err)
	}
	if want := "![图片](" + up.URL + ")"; up.Markdown != want {
		t.Fatalf("media markdown: got %q want %q", up.Markdown, want)
	}

	// Served bytes must match what was uploaded, and disk holds the file.
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/"+up.URL, nil))
	if rr.Code != 200 || !bytes.Equal(rr.Body.Bytes(), png) {
		t.Fatalf("media serve: %d %q", rr.Code, rr.Body.String())
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("media must live on disk: %v, entries=%d", err, len(entries))
	}

	// Delete the media row and confirm the file is gone.
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("DELETE", "/api/homework/media/"+strconv.FormatInt(up.ID, 10), nil))
	if rr.Code != 200 {
		t.Fatalf("media delete: %d %s", rr.Code, rr.Body.String())
	}
	entries, _ = os.ReadDir(dir)
	if len(entries) != 0 {
		t.Fatalf("media file not removed, entries=%d", len(entries))
	}
}

// 作业 and 课文笔记 share one table but must never leak into each other's
// list. Also checks the ALTER TABLE path used to migrate older databases.
func TestHomeworkKindIsolation(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "hw.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Simulate an old DB: create the table without the kind column, then let
	// migrate() add it.
	if _, err = db.Exec(`CREATE TABLE homework_doc (
		id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
		markdown TEXT NOT NULL DEFAULT '', doc_type TEXT NOT NULL DEFAULT 'writing',
		answer TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if err = addColumns(db, "homework_doc", []struct{ name, ddl string }{
		{"kind", "ALTER TABLE homework_doc ADD COLUMN kind TEXT NOT NULL DEFAULT 'homework'"},
	}); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerHomeworkRoutes(mux, db)

	post := func(name, kind string) {
		t.Helper()
		rr := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/api/homework",
			strings.NewReader(`{"name":"`+name+`","markdown":"x","kind":"`+kind+`"}`))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(rr, req)
		if rr.Code != 201 {
			t.Fatalf("create %s/%s: %d %s", name, kind, rr.Code, rr.Body.String())
		}
	}
	post("HW only", "homework")
	post("Lesson only", "lesson")
	post("Legacy default", "")

	for _, tc := range []struct {
		kind string
		want string
		hide string
	}{
		{"homework", "HW only", "Lesson only"},
		{"lesson", "Lesson only", "HW only"},
	} {
		rr := httptest.NewRecorder()
		mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/homework/list?kind="+tc.kind, nil))
		body := rr.Body.String()
		if rr.Code != 200 || !bytes.Contains(rr.Body.Bytes(), []byte(tc.want)) || bytes.Contains(rr.Body.Bytes(), []byte(tc.hide)) {
			t.Fatalf("list kind=%s: %d %s", tc.kind, rr.Code, body)
		}
	}
	// Legacy rows without an explicit kind land in 作业, not 课文笔记.
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/homework/list?kind=homework", nil))
	if !bytes.Contains(rr.Body.Bytes(), []byte("Legacy default")) {
		t.Fatalf("legacy row missing from homework list: %s", rr.Body.String())
	}
}

// schemaSQL runs before migrate(), so it must not reference columns that only
// migrate adds (kind on old homework_doc tables).
func TestSchemaSQLRunsOnLegacyHomeworkDoc(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "legacy.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`ALTER TABLE homework_doc DROP COLUMN kind;`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`ALTER TABLE homework_doc DROP COLUMN doc_type;`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`ALTER TABLE homework_doc DROP COLUMN answer;`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatalf("schema on legacy db: %v", err)
	}
	if err = migrate(db); err != nil {
		t.Fatalf("migrate legacy db: %v", err)
	}
	cols, err := tableColumns(db, "homework_doc")
	if err != nil {
		t.Fatal(err)
	}
	if !cols["kind"] || !cols["doc_type"] || !cols["answer"] {
		t.Fatalf("columns missing after migrate: %v", cols)
	}
	var name string
	if err = db.QueryRow(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_homework_doc_kind'`).Scan(&name); err != nil {
		t.Fatalf("kind index missing after migrate: %v", err)
	}
}

// Dictation documents carry a correct answer that the reading page compares
// against the learner's typing. Old clients omitting doc_type stay in writing
// mode, and a partial PUT (e.g. just the answer) must not clear other fields.
func TestHomeworkDictationFields(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "hw.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	if err = migrate(db); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerHomeworkRoutes(mux, db)

	post := func(body string) int64 {
		t.Helper()
		rr := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/api/homework", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(rr, req)
		if rr.Code != 201 {
			t.Fatalf("create: %d %s", rr.Code, rr.Body.String())
		}
		var r struct{ ID int64 `json:"id"` }
		if err = json.Unmarshal(rr.Body.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		return r.ID
	}
	get := func(id int64) map[string]any {
		t.Helper()
		rr := httptest.NewRecorder()
		mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/homework/"+strconv.FormatInt(id, 10), nil))
		if rr.Code != 200 {
			t.Fatalf("read: %d %s", rr.Code, rr.Body.String())
		}
		var d map[string]any
		if err = json.Unmarshal(rr.Body.Bytes(), &d); err != nil {
			t.Fatal(err)
		}
		return d
	}

	dictID := post(`{"name":"Dictee","markdown":"!audio[音频](api/homework/media/1)","doc_type":"dictation","answer":"Il fait beau."}`)
	if d := get(dictID); d["doc_type"] != "dictation" || d["answer"] != "Il fait beau." {
		t.Fatalf("dictation fields lost: %v", d)
	}
	writeID := post(`{"name":"Essay","markdown":"Bonjour"}`)
	if d := get(writeID); d["doc_type"] != "writing" || d["answer"] != "" {
		t.Fatalf("legacy default must be writing: %v", d)
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("PUT", "/api/homework/"+strconv.FormatInt(dictID, 10),
		strings.NewReader(`{"answer":"Il fait beau aujourd'hui."}`))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rr, req)
	if rr.Code != 200 {
		t.Fatalf("answer-only save: %d %s", rr.Code, rr.Body.String())
	}
	d := get(dictID)
	if d["answer"] != "Il fait beau aujourd'hui." || d["markdown"] != "!audio[音频](api/homework/media/1)" {
		t.Fatalf("partial save clobbered other fields: %v", d)
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/homework/list", nil))
	if !bytes.Contains(rr.Body.Bytes(), []byte(`"doc_type":"dictation"`)) {
		t.Fatalf("list missing doc_type: %s", rr.Body.String())
	}

	rr = httptest.NewRecorder()
	req = httptest.NewRequest("PUT", "/api/homework/"+strconv.FormatInt(dictID, 10),
		strings.NewReader(`{"doc_type":"writing"}`))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rr, req)
	if rr.Code != 200 || get(dictID)["doc_type"] != "writing" {
		t.Fatalf("type switch failed: %d %s", rr.Code, rr.Body.String())
	}
}
