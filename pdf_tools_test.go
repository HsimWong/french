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

// The PDF tool only stores bytes and JSON; this smoke test keeps upload,
// retrieval and overlay round trips honest without needing a real PDF parser.
func TestToolPDFRoutes(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "pdfs")
	t.Setenv("TOOL_PDF_DIR", dir)
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "tools.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerToolRoutes(mux, db)

	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	part, err := w.CreateFormFile("file", "chapitre.pdf")
	if err != nil {
		t.Fatal(err)
	}
	pdf := []byte("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n")
	if _, err = part.Write(pdf); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/api/tools/pdf", &body)
	req.Header.Set("Content-Type", w.FormDataContentType())
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != 201 {
		t.Fatalf("upload: %d %s", rr.Code, rr.Body.String())
	}
	var up struct {
		ID int64 `json:"id"`
	}
	if err = json.Unmarshal(rr.Body.Bytes(), &up); err != nil || up.ID == 0 {
		t.Fatalf("upload response: %s %v", rr.Body.String(), err)
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/pdf/"+strconv.FormatInt(up.ID, 10), nil))
	if rr.Code != 200 || !bytes.Equal(rr.Body.Bytes(), pdf) {
		t.Fatalf("download: %d %q", rr.Code, rr.Body.String())
	}
	stored, err := os.ReadFile(filepath.Join(dir, strconv.FormatInt(up.ID, 10)+".pdf"))
	if err != nil || !bytes.Equal(stored, pdf) {
		t.Fatalf("PDF must live on disk: %v", err)
	}

	payload := `{"overlays":[{"id":"a1","page":2,"type":"highlight","x":0.1,"y":0.2,"w":0.3,"h":0.05,"color":"#ffe08a","text":""},{"id":"a2","page":2,"type":"cover","x":0.4,"y":0.2,"w":0.2,"h":0.04,"color":"#ffffff","text":"corrigé"}]}`
	rr = httptest.NewRecorder()
	req = httptest.NewRequest("PUT", "/api/tools/pdf/"+strconv.FormatInt(up.ID, 10)+"/overlays", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rr, req)
	if rr.Code != 200 {
		t.Fatalf("save overlays: %d %s", rr.Code, rr.Body.String())
	}
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/tools/pdf/"+strconv.FormatInt(up.ID, 10)+"/overlays", nil))
	var got struct {
		Overlays []pdfOverlay `json:"overlays"`
	}
	if err = json.Unmarshal(rr.Body.Bytes(), &got); err != nil || len(got.Overlays) != 2 || got.Overlays[1].Text != "corrigé" {
		t.Fatalf("overlay round trip: %s %v", rr.Body.String(), err)
	}
}
