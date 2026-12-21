package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestTestgenIngestAndPractice(t *testing.T) {
	t.Setenv("SPEAKING_INGEST_TOKEN", "testgen-secret")
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "testgen.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerTestgenRoutes(mux, db)

	post := func(body, token string) *httptest.ResponseRecorder {
		t.Helper()
		rr := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/api/tools/testgen/ingest", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		mux.ServeHTTP(rr, req)
		return rr
	}
	set := `{"date":"2026-12-21","title":" jour 1 ","questions":[
		{"type":"choice","prompt":"Il ___ Paris.","options":["habite","habiter"],"answer":"habite","hint":"verbe habiter"},
		{"type":"fill","prompt":"Je ___ (aller) au marché.","answer":"vais"},
		{"type":"translate","prompt":"他每天学法语。","answer":"Il étudie le français chaque jour."},
		{"type":"writing","prompt":"Décrivez votre journée.","answer":""}]}`

	if rr := post(set, ""); rr.Code != 401 {
		t.Fatalf("missing token: %d %s", rr.Code, rr.Body.String())
	}
	if rr := post(set, "wrong"); rr.Code != 401 {
		t.Fatalf("bad token: %d %s", rr.Code, rr.Body.String())
	}
	rr := post(set, "testgen-secret")
	if rr.Code != 200 || !bytes.Contains(rr.Body.Bytes(), []byte(`"count":4`)) {
		t.Fatalf("ingest: %d %s", rr.Code, rr.Body.String())
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/testgen/list", nil))
	body := rr.Body.String()
	if rr.Code != 200 || !bytes.Contains(rr.Body.Bytes(), []byte("2026-12-21")) || !bytes.Contains(rr.Body.Bytes(), []byte(`"count":4`)) {
		t.Fatalf("list: %d %s", rr.Code, body)
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/testgen/2026-12-21", nil))
	var practice struct {
		Title     string `json:"title"`
		Questions []struct {
			Type    string   `json:"type"`
			Options []string `json:"options"`
			Answer  string   `json:"answer"`
		} `json:"questions"`
	}
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &practice) != nil {
		t.Fatalf("read: %d %s", rr.Code, rr.Body.String())
	}
	if practice.Title != "jour 1" || len(practice.Questions) != 4 {
		t.Fatalf("set content: %+v", practice)
	}
	if practice.Questions[0].Answer != "" || len(practice.Questions[0].Options) != 2 {
		t.Fatalf("answers must be hidden by default: %+v", practice.Questions[0])
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/testgen/2026-12-21?with_keys=1", nil))
	if !bytes.Contains(rr.Body.Bytes(), []byte("habite")) {
		t.Fatalf("with_keys must expose answers: %s", rr.Body.String())
	}

	// Republishing the same date replaces the questions, not appends them.
	rr = post(`{"date":"2026-12-21","questions":[{"type":"fill","prompt":"Bonjour","answer":"salut"}]}`, "testgen-secret")
	if rr.Code != 200 {
		t.Fatalf("replace: %d %s", rr.Code, rr.Body.String())
	}
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/testgen/2026-12-21", nil))
	var again struct{ Questions []map[string]any `json:"questions"` }
	if json.Unmarshal(rr.Body.Bytes(), &again) != nil || len(again.Questions) != 1 {
		t.Fatalf("replace failed: %s", rr.Body.String())
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("DELETE", "/api/tools/testgen/2026-12-21", nil))
	if rr.Code != 200 {
		t.Fatalf("delete: %d %s", rr.Code, rr.Body.String())
	}
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/testgen/list", nil))
	if bytes.Contains(rr.Body.Bytes(), []byte("2026-12-21")) {
		t.Fatalf("deleted set still listed: %s", rr.Body.String())
	}
}
