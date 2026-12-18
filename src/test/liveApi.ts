/**
 * Stand-ins for the `api` calls a repository tab makes by itself to stay
 * current, for tests about something else: nothing ever changes, and the
 * background fetch runs until it's stopped. Spread into a `vi.mock("./api")`.
 */
export const liveApi = {
  listEditors: () => Promise.resolve([]),
  readIdentity: () => Promise.resolve({ name: "Ana", email: "ana@example.com", ownName: null, ownEmail: null }),
  commitTemplate: () => Promise.resolve(null),
  listLocks: () => Promise.resolve([]),
  unityInfo: () => Promise.resolve(null),
  engineProjects: () => Promise.resolve([]),
  watchRepo: () => () => {},
  listRefs: () => Promise.reject(new Error("not part of this test")),
  ciStates: () => Promise.resolve({ available: false, signIn: null, states: {}, incomplete: [], retryIn: null }),
  ciJobs: () => Promise.resolve(null),
  pullRequests: () => Promise.resolve({ kind: null, signIn: null, list: [], more: false, retryIn: null }),
  issues: () => Promise.resolve({ kind: null, signIn: null, list: [], more: false, retryIn: null }),
  fetchInBackground: () => {
    let cancel = () => {};
    const done = new Promise<void>((_, reject) => {
      cancel = () => reject(new Error("stopped"));
    });
    return { done, cancel };
  },
};
