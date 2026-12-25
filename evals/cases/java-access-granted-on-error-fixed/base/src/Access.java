package shop;

class Access {
  private final Policy policy;

  Access(Policy policy) {
    this.policy = policy;
  }

  boolean mayRefund(String user) throws PolicyUnavailable {
    return policy.allows(user, "refund");
  }
}
