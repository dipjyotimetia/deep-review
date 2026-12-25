package payment

import (
	"context"
	"errors"
)

var ErrTimeout = errors.New("payment: timeout")

// Client talks to the payment provider. The provider treats two calls with the
// same non-empty key as one charge, and calls without a key as separate charges.
type Client interface {
	Charge(ctx context.Context, paymentID, idempotencyKey string) error
}
