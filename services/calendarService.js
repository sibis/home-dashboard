const fs = require('fs');
const { google } = require('googleapis');
const { BaseService } = require('../lib/BaseService');
const { AUTH_PATH } = require('../lib/paths');

// Look this far ahead so there are enough events to fill the dashboard even in quiet weeks
const LOOKAHEAD_DAYS = 30;
const MAX_EVENTS_PER_CALENDAR = 20;
const MAX_EVENTS_SHOWN = 6;

/**
 * Calendar Service (Google Calendar) - OPTIONAL
 * Provides upcoming calendar events
 */
class CalendarService extends BaseService {
  constructor(cacheTTLMinutes = 30) {
    super({
      name: 'Calendar',
      cacheKey: 'calendar',
      cacheTTL: cacheTTLMinutes * 60 * 1000,
      retryAttempts: 2,
      retryCooldown: 1000,
    });
  }

  isEnabled() {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const auth = this.loadTokens();
    const hasTokens = auth.google?.tokens != null;
    return !!(clientId && clientSecret && hasTokens);
  }

  loadTokens() {
    try {
      if (fs.existsSync(AUTH_PATH)) {
        const auth = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf-8'));
        return auth;
      }
    } catch (_) {}
    return {};
  }

  getOAuthClient(baseUrl) {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${baseUrl}/auth/google/callback`;
    
    return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  }

  getAuthorizedClient(baseUrl) {
    const oauth2Client = this.getOAuthClient(baseUrl);
    const auth = this.loadTokens();
    const tokens = auth.google?.tokens;
    if (!tokens) return null;

    oauth2Client.setCredentials(tokens);
    oauth2Client.on('tokens', (newTokens) => {
      const merged = { ...(tokens || {}), ...newTokens };
      this.saveTokens(merged);
    });

    return oauth2Client;
  }

  saveTokens(tokens) {
    try {
      const auth = fs.existsSync(AUTH_PATH) 
        ? JSON.parse(fs.readFileSync(AUTH_PATH, 'utf-8')) 
        : {};
      auth.google = auth.google || {};
      auth.google.tokens = tokens;
      fs.writeFileSync(AUTH_PATH, JSON.stringify(auth, null, 2));
    } catch (e) {
      console.warn('Failed to save Google tokens:', e.message);
    }
  }

  async fetchData(config, logger) {
    const authClient = this.getAuthorizedClient(config.baseUrl);
    if (!authClient) throw new Error('Google not authenticated');

    // Read selected calendars from auth.json
    const authData = this.loadTokens();
    const calendarIds = authData.google?.selectedCalendars || [];
    const timezone = config.timezone || 'America/Los_Angeles';

    if (calendarIds.length === 0) {
      throw new Error('No calendars selected');
    }
    
    const calendar = google.calendar({ version: 'v3', auth: authClient });

    const now = new Date();
    const timeMin = now.toISOString();
    const timeMax = new Date(now.getTime() + LOOKAHEAD_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // Events keyed by title + start time so the same event on several calendars is kept once
    const eventMap = new Map();
    const errors = [];
    for (const calId of calendarIds) {
      try {
        const res = await calendar.events.list({
          calendarId: calId,
          timeMin,
          timeMax,
          maxResults: MAX_EVENTS_PER_CALENDAR,
          singleEvents: true,
          orderBy: 'startTime',
          timeZone: timezone,
        });

        const items = res.data.items || [];
        for (const ev of items) {
          // Skip all-day events
          if (ev.start && ev.start.date && !ev.start.dateTime) continue;
          
          const start = ev.start.dateTime || ev.start.date;
          const startDate = new Date(start);
          
          // Only include events that haven't started yet (the API already limits the upper bound)
          if (startDate < now) continue;

          const title = ev.summary || 'Untitled';
          const key = `${title.trim().toLowerCase()}|${startDate.getTime()}`;
          const existing = eventMap.get(key);
          if (existing) {
            existing.calendars.add(calId);
          } else {
            eventMap.set(key, { title, start, startDate, calendars: new Set([calId]) });
          }
        }
      } catch (e) {
        errors.push(e);
        logger.warn?.(`[Calendar] Failed to fetch events for ${calId}: ${e.message}`);
      }
    }

    // If every calendar failed (e.g. expired token), throw so the last good events are kept
    // instead of caching an empty list
    if (errors.length === calendarIds.length) throw errors[0];

    // Events on only one calendar get that calendar's first letter, e.g. "Coffee (s)".
    // Events shared across calendars are shown once with no tag.
    const events = [...eventMap.values()].map(ev => {
      if (ev.calendars.size !== 1) return ev;
      const [calId] = ev.calendars;
      return { ...ev, title: `${ev.title} (${calId.charAt(0).toLowerCase()})` };
    });

    events.sort((a, b) => a.startDate - b.startDate);
    return { events: events.slice(0, MAX_EVENTS_SHOWN), timezone };
  }

  mapToDashboard(apiData, config) {
    const now = new Date();
    const timezone = apiData.timezone || 'America/Los_Angeles';

    return apiData.events.map(ev => ({
      title: ev.title,
      time: this.formatRelativeTime(ev.start, now, timezone),
    }));
  }

  formatRelativeTime(dateStr, now, tz) {
    const target = new Date(dateStr);
    const sameDay = target.toLocaleDateString('en-US', { timeZone: tz }) === now.toLocaleDateString('en-US', { timeZone: tz });
    
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const isTomorrow = target.toLocaleDateString('en-US', { timeZone: tz }) === tomorrow.toLocaleDateString('en-US', { timeZone: tz });
    
    const timeStr = target.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz }).toLowerCase();
    
    if (sameDay) return `Today at ${timeStr}`;
    if (isTomorrow) return `Tomorrow at ${timeStr}`;
    
    const diffDays = Math.round((target - now) / (1000 * 60 * 60 * 24));
    if (diffDays > 0 && diffDays <= 7) return `In ${diffDays} days at ${timeStr}`;
    
    // Further out than a week: show the date, e.g. "Mon, Dec 1 at 4:30 pm"
    const dayLabel = target.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: tz });
    return `${dayLabel} at ${timeStr}`;
  }
}

// OAuth helper functions for server.js
const service = new CalendarService();

function buildAuthUrl(baseUrl) {
  const oauth2Client = service.getOAuthClient(baseUrl);
  const scopes = ['https://www.googleapis.com/auth/calendar.readonly'];
  return oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: scopes,
  });
}

async function handleOAuthCallback(baseUrl, code) {
  const oauth2Client = service.getOAuthClient(baseUrl);
  const { tokens } = await oauth2Client.getToken(code);
  service.saveTokens(tokens);
  return tokens;
}

function isAuthed() {
  const auth = service.loadTokens();
  const tokens = auth.google?.tokens;
  return !!(tokens && (tokens.refresh_token || tokens.access_token));
}

async function listCalendars(baseUrl, logger = console) {
  const auth = service.getAuthorizedClient(baseUrl);
  if (!auth) throw new Error('Google not authenticated');
  const calendar = google.calendar({ version: 'v3', auth });
  const res = await calendar.calendarList.list({ maxResults: 250 });
  const items = res.data.items || [];
  return items.map(it => ({ id: it.id, summary: it.summary, primary: !!it.primary }));
}

module.exports = {
  CalendarService,
  buildAuthUrl,
  handleOAuthCallback,
  isAuthed,
  listCalendars,
};
