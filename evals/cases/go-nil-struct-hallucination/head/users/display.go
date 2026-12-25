package users

func DisplayName(r *Repository, id string) string {
	user := r.GetUser(id)
	return user.Name
}
