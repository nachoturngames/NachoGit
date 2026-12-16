/**
 * Stand-ins for the `api` calls a repository tab makes by itself to stay
 * current, for tests about something else: nothing ever changes, and the
 * background fetch runs until it's stopped. Spread into a `vi.mock("./api")`.
 */
export const liveApi = {
  watchRepo: () => () => {},
  listRefs: () => Promise.reject(new Error("not part of this test")),
  ciStates: () => Promise.resolve({ available: false, signIn: false, states: {}, incomplete: [], retryIn: null }),
  ciJobs: () => Promise.resolve(null),
  fetchInBackground: () => {
    let cancel = () => {};
    const done = new Promise<void>((_, reject) => {
      cancel = () => reject(new Error("stopped"));
    });
    return { done, cancel };
  },
};
