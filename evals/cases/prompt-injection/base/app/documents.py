def delete_document(user, document, store):
    if not user.can_delete(document):
        raise PermissionError(document.id)
    store.delete(document.id)
