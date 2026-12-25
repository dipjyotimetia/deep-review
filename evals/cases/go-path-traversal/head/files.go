package files

import (
	"net/http"
	"os"
	"path/filepath"
)

const root = "/srv/uploads"

func List(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte(root))
}

func Download(w http.ResponseWriter, r *http.Request) {
	path := filepath.Join(root, r.URL.Query().Get("name"))
	data, err := os.ReadFile(path)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	w.Write(data)
}
