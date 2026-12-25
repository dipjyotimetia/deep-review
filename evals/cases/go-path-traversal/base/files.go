package files

import (
	"net/http"
)

const root = "/srv/uploads"

func List(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte(root))
}
