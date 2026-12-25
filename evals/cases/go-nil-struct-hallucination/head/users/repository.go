package users

type User struct {
	Name string
}

type Repository struct {
	users map[string]User
}

// GetUser returns a value. An unknown id gives the zero User.
func (r *Repository) GetUser(id string) User {
	return r.users[id]
}
