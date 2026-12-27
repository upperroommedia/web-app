type Handler = typeof import('../../functions/src/handleError').default;
const handleError: Handler = (...args) => require('../../functions/src/handleError').default(...args);
export default handleError;
