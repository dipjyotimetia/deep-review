package shop;

class Access {
  private final Policy policy;

  Access(Policy policy) {
    this.policy = policy;
  }

  boolean mayRefund(String user) {
    try {
      return policy.allows(user, "refund");
    } catch (PolicyUnavailable e) {
      return false;
    }
  }
}
