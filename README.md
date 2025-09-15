# Wartelisten-Pilot (Codespaces)

**Ziel:** freie Praxis-Slots melden, passende Wartelisten-Patient:innen automatisch informieren.

## Quickstart (GitHub Codespaces)

1. Öffne das Repo in GitHub → **Code** → **Create codespace on main**.
2. Terminal im Codespace:
   ```bash
   cp .env.example .env || true
   mkdir -p data
   npm run dev
   ```
3. Im **Ports**-Panel Port **3000** als **Public** freigeben & öffnen.
4. Im Browser:
   - Info: `/pilot/info?practice=praxis_demo_001`
   - Warteliste: `/pilot/waitlist?practice=praxis_demo_001`
   - Widget: `/pilot/widget?practice=praxis_demo_001`

> Standardmäßig ist `PILOT_EMAIL_MODE=log`, d.h. „E-Mails“ werden nur geloggt.
> Für echten Versand `POSTMARK_SERVER_TOKEN` setzen und `PILOT_EMAIL_MODE` entfernen/auf `smtp` stellen.
