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
	// pdf.js opens the document by URL and seeks with Range requests; a 206
	// partial response is what keeps a 60 MB file from being fully downloaded.
	req = httptest.NewRequest("GET", "/api/tools/pdf/"+strconv.FormatInt(up.ID, 10), nil)
	req.Header.Set("Range", "bytes=0-9")
	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != 206 || !bytes.Equal(rr.Body.Bytes(), pdf[:10]) {
		t.Fatalf("range: %d %q", rr.Code, rr.Body.String())
	}
	if !strings.Contains(rr.Header().Get("Content-Range"), "bytes 0-9/") {
		t.Fatalf("range header: %q", rr.Header().Get("Content-Range"))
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

// Creating a PDF annotation must work with an empty text and an overlay id:
// the INSERT gained pdf columns and previously had one placeholder too few.
func TestPDFNoteCreation(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "notes.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`INSERT INTO course(id, code, title_fr, level, source_book) VALUES(1,'T','Test','A1','test')`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`INSERT INTO chapter(id, course_id, seq, title_fr) VALUES(1,1,1,'Chapitre 1')`); err != nil {
		t.Fatal(err)
	}
	res, err := db.Exec(`INSERT INTO tool_pdf(name, size, data, overlays_json, created_at, updated_at)
		VALUES('doc.pdf', 100, ?, '[]', ?, ?)`, []byte{}, "now", "now")
	if err != nil {
		t.Fatal(err)
	}
	pdfID, _ := res.LastInsertId()

	mux := http.NewServeMux()
	registerRoutes(mux, db)

	payload := `{"pdf_id":` + strconv.FormatInt(pdfID, 10) + `,"pdf_page":3,"pdf_overlay_id":"ov-1","quote":"PDF 第 3 页","text":""}`
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/notes", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rr, req)
	if rr.Code != 201 {
		t.Fatalf("create PDF note: %d %s", rr.Code, rr.Body.String())
	}
	var created struct {
		ID int `json:"id"`
	}
	if err = json.Unmarshal(rr.Body.Bytes(), &created); err != nil || created.ID == 0 {
		t.Fatalf("create response: %s %v", rr.Body.String(), err)
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest("GET", "/api/notes?pdf_id="+strconv.FormatInt(pdfID, 10), nil))
	var listed struct {
		Notes []struct {
			ID           int    `json:"id"`
			PDFOverlayID string `json:"pdf_overlay_id"`
			Text         string `json:"text"`
		} `json:"notes"`
	}
	if err = json.Unmarshal(rr.Body.Bytes(), &listed); err != nil || len(listed.Notes) != 1 {
		t.Fatalf("list PDF notes: %s %v", rr.Body.String(), err)
	}
	if listed.Notes[0].PDFOverlayID != "ov-1" {
		t.Fatalf("overlay id lost: %+v", listed.Notes[0])
	}
}
