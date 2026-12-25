package payment

import "context"

type Service struct {
	client Client
}

func (s *Service) ProcessPayment(ctx context.Context, paymentID, key string) error {
	return retryCharge(ctx, s.client, paymentID)
}
