package payment

import (
	"context"
	"errors"
)

// retryCharge submits the charge up to three times.
func retryCharge(ctx context.Context, c Client, paymentID string) error {
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		if err = c.Charge(ctx, paymentID, ""); err == nil || !errors.Is(err, ErrTimeout) {
			return err
		}
	}
	return err
}
