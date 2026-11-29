import { createApp } from '../server';

/**
 * Vercel catch-all Function for the existing Express API.
 *
 * Keep Vite responsible for the static application build. This adapter only
 * exposes the routes already registered by createApp(); it deliberately does
 * not start a listener or serve dist from the Function.
 */
const app = createApp();

export default app;
