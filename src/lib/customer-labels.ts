/** Lists on the Customers page. */
export const CUSTOMER_VIEWS = ["all", "due", "new"] as const;
export type CustomerView = (typeof CUSTOMER_VIEWS)[number];

export const CUSTOMER_VIEW_LABEL: Record<CustomerView, string> = {
  all: "All",
  due: "Due for servicing / replacement",
  new: "New this month",
};

/** A customer who hasn't been back for this long can get the "we miss you" message. */
export const LOST_AFTER_DAYS = 60;
