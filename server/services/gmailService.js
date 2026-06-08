require('dotenv').config();
const Imap         = require('imap');
const { simpleParser } = require('mailparser');
const nodemailer   = require('nodemailer');
const fs           = require('fs');
const path         = require('path');

// ─── Ensure upload directory exists ──────────────────────────────────────────
const UPLOADS_DIR = path.join(__dirname, '../../public/uploads/messages');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  console.log('[Gmail] Created uploads dir:', UPLOADS_DIR);
}
const Ticket = require('../models/Ticket');
const Message = require('../models/Message');
const Customer = require('../models/Customer');
const ActivityLog = require('../models/ActivityLog');
const User   = require('../models/User');
const notify = require('./notificationService');

// ─── Send assignment notification email to agent ───────────────────────────────
const sendAssignmentEmail = async (agent, ticket) => {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD || !agent?.email) return;
  try {
    const t = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }
    });
    const priorityColors = { low:'#6366f1', medium:'#f59e0b', high:'#ef4444', urgent:'#dc2626' };
    const color = priorityColors[ticket.priority] || '#6366f1';
    const dashUrl = process.env.APP_URL || 'http://localhost:5000';
    await t.sendMail({
      from: `TradeMAV Support <${process.env.GMAIL_USER}>`,
      to: agent.email,
      subject: `[TradeMAV] Ticket Assigned: ${ticket.ticketNumber} — ${ticket.subject}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f9fafb;border-radius:12px;overflow:hidden;">
          <div style="background:linear-gradient(135deg,#4f46e5,#7c3aed);padding:28px 32px;">
            <h1 style="color:#fff;margin:0;font-size:20px;font-weight:700;">TradeMAV</h1>
            <p style="color:rgba(255,255,255,.75);margin:6px 0 0;font-size:13px;">Support Desk</p>
          </div>
          <div style="padding:28px 32px;background:#fff;">
            <p style="font-size:15px;color:#374151;margin:0 0 16px;">Hi <strong>${agent.name}</strong>,</p>
            <p style="font-size:14px;color:#374151;margin:0 0 20px;">A new ticket has been assigned to you:</p>
            <div style="background:#f3f4f6;border-radius:10px;padding:20px;margin-bottom:24px;">
              <table style="width:100%;border-collapse:collapse;">
                <tr><td style="padding:6px 0;font-size:13px;color:#6b7280;width:120px;">Ticket ID</td>
                    <td style="padding:6px 0;font-size:13px;font-weight:700;font-family:monospace;color:#111827;">${ticket.ticketNumber}</td></tr>
                <tr><td style="padding:6px 0;font-size:13px;color:#6b7280;">Subject</td>
                    <td style="padding:6px 0;font-size:13px;font-weight:600;color:#111827;">${ticket.subject}</td></tr>
                <tr><td style="padding:6px 0;font-size:13px;color:#6b7280;">Priority</td>
                    <td style="padding:6px 0;"><span style="background:${color}20;color:${color};font-size:12px;font-weight:700;padding:3px 10px;border-radius:20px;text-transform:uppercase;">${ticket.priority}</span></td></tr>
                <tr><td style="padding:6px 0;font-size:13px;color:#6b7280;">Customer</td>
                    <td style="padding:6px 0;font-size:13px;color:#374151;">${ticket.customer?.name || 'Unknown'} &lt;${ticket.customer?.email || ''}&gt;</td></tr>
                <tr><td style="padding:6px 0;font-size:13px;color:#6b7280;vertical-align:top;">Message</td>
                    <td style="padding:6px 0;font-size:13px;color:#374151;">${String(ticket.description || '').substring(0,300)}${(ticket.description||'').length>300?'…':''}</td></tr>
              </table>
            </div>
            <a href="${dashUrl}/tickets.html" style="display:inline-block;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600;">View Ticket →</a>
          </div>
          <div style="padding:16px 32px;background:#f3f4f6;font-size:12px;color:#9ca3af;text-align:center;">
            TradeMAV Support Desk • Automated notification
          </div>
        </div>`
    });
    console.log(`[Gmail] Assignment email sent → ${agent.email} for ${ticket.ticketNumber}`);
  } catch (err) {
    console.error('[Gmail] Assignment email failed:', err.message);
  }
};

let transporter = null;
let ioInstance = null;
let rrIndex = 0; // round-robin cursor for auto-assign

// ─── Server start time — only poll emails received on/after today ─────────────
const SERVER_START_DATE = new Date();
console.log(`[Gmail] Server start: ${SERVER_START_DATE.toISOString()}`);

// ─── In-memory processed set: stores messageIds we've already handled THIS run.
// Combined with DB dedup, this is the two-layer guard against duplicate tickets.
// Problem was: markSeen:false + search ALL means every poll sees the same emails.
// Solution: track processed messageIds in memory + DB. Never mark seen in Gmail.
const processedThisRun = new Set();

const setSocketIO = (io) => { ioInstance = io; };

// ─── Round-robin auto-assign ──────────────────────────────────────────────────
const getNextActiveAgent = async () => {
  // Only assign to agents (not admins) who are marked active
  const agents = await User.find({ 
    role: { $in: ['agent', 'admin'] }, 
    status: 'active'
  })
    .select('_id name email notif_assignment notif_email notif_new_ticket notif_customer_reply notif_browser')
    .sort({ createdAt: 1 });
  if (!agents.length) return null;
  rrIndex = rrIndex % agents.length;
  const agent = agents[rrIndex];
  rrIndex = (rrIndex + 1) % agents.length;
  return agent;
};

// ─── Nodemailer ───────────────────────────────────────────────────────────────
const initializeTransporter = () => {
  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }
  });
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
const parseEmailAddress = (str) => {
  if (!str) return '';
  const m = str.match(/<([^>]+)>/);
  return m ? m[1].trim() : str.trim();
};

const parseSenderName = (str) => {
  if (!str) return 'Unknown';
  const m = str.match(/^([^<]+)</);
  return m ? m[1].trim() : str.split('@')[0];
};

const htmlToPlainText = (html) => {
  if (!html) return '';
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n').trim();
};

const extractBody = (parsed) => {
  if (parsed.text && parsed.text.trim()) return parsed.text.trim();
  if (parsed.html) {
    const plain = htmlToPlainText(parsed.html);
    if (plain) return plain;
  }
  return '(No message body)';
};

const findOrCreateCustomer = async (email, name = 'Unknown') => {
  let c = await Customer.findOne({ email: email.toLowerCase() });
  if (!c) {
    c = new Customer({ name, email: email.toLowerCase(), status: 'active' });
    await c.save();
    console.log(`[Gmail] New customer: ${email}`);
  }
  return c;
};

// ─── Process one email ────────────────────────────────────────────────────────
const handleIncomingEmail = async (emailData) => {
  try {
    const { from, subject, body, messageId, attachments = [] } = emailData;
    const safeBody = (body && body.trim()) ? body.trim() : '(No message body)';
    const fromEmail = parseEmailAddress(from);
    const fromName  = parseSenderName(from);

    if (!fromEmail) { console.warn('[Gmail] Cannot parse sender, skipping.'); return null; }

    // ── DEDUP LAYER 1: in-memory set (fast, catches within-run dupes) ────────
    if (messageId && processedThisRun.has(messageId)) {
      console.log('[Gmail] Already processed this run, skipping:', messageId);
      return null;
    }

    // ── DEDUP LAYER 2: database check (catches across-run dupes) ─────────────
    if (messageId) {
      const existing = await Message.findOne({ gmailMessageId: messageId });
      if (existing) {
        console.log('[Gmail] Already in DB, skipping:', messageId);
        // Add to in-memory set so future polls within same run skip faster
        processedThisRun.add(messageId);
        return null;
      }
    }

    // Mark as being processed immediately to prevent race conditions
    // if poll overlaps (shouldn't happen with setInterval but be safe)
    if (messageId) processedThisRun.add(messageId);

    // ── Existing ticket (reply to same thread)? ───────────────────────────────
    const ticketRef = subject.match(/\[?(TM-\d+)\]?/i);
    let ticket = null;
    if (ticketRef) {
      ticket = await Ticket.findOne({ ticketNumber: ticketRef[1].toUpperCase() });
    }

    if (ticket) {
      if (['resolved', 'closed', 'waiting-customer'].includes(ticket.status)) {
        ticket.status = 'open';
      }
      ticket.updatedAt = new Date();
      await ticket.save();
      console.log(`[Gmail] Reply on existing ticket ${ticket.ticketNumber}`);
    } else {
      // ── New ticket ──────────────────────────────────────────────────────────
      const customer = await findOrCreateCustomer(fromEmail, fromName);

      ticket = new Ticket({
        subject: subject.replace(/^(re|fwd?):\s*/i, '').trim() || '(No Subject)',
        description: safeBody,
        customer: customer._id,
        channel: 'email',
        gmailMessageId: messageId,
        status: 'open',
        priority: 'medium'
      });
      await ticket.save();

      // ── Auto-assign to next active agent (round-robin) ────────────────────
      const agent = await getNextActiveAgent();
      if (agent) {
        ticket.assignedAgent = agent._id;
        await ticket.save();
        await ActivityLog.create({
          ticket: ticket._id, user: null,
          action: 'auto_assigned', actionType: 'assign',
          description: `Auto-assigned to ${agent.name}`
        });
        console.log(`[Gmail] Ticket ${ticket.ticketNumber} auto-assigned → ${agent.name}`);

        // Notify the assigned agent via socket
        // Send assignment email notification to the agent
        // Fire assignment email via shared notification service
        // Always populate fresh so customer.name/email are guaranteed
        setImmediate(async () => {
          try {
            const [agentFull, ticketFull] = await Promise.all([
              User.findById(agent._id).select('name email'),
              Ticket.findById(ticket._id)
                .populate('customer', 'name email')
                .populate('assignedAgent', 'name email')
            ]);
            if (agentFull && ticketFull) {
              await notify.sendTicketAssignedEmail(agentFull, ticketFull, 'email_created');
            }
          } catch (e) { console.error('[Gmail] Assignment email error:', e.message); }
        });

        if (ioInstance) {
          ioInstance.emit('ticket:assigned', {
            ticketId: ticket._id.toString(),
            agentId: agent._id.toString(),
            agentName: agent.name,
            ticketNumber: ticket.ticketNumber
          });
        }
      }

      customer.totalTickets = (customer.totalTickets || 0) + 1;
      await customer.save();

      await ActivityLog.create({
        ticket: ticket._id, user: null,
        action: 'created_from_email', actionType: 'create',
        description: `New ticket from ${fromEmail}`
      });
      console.log(`[Gmail] New ticket: ${ticket.ticketNumber} from ${fromEmail}`);
    }

    // ── Save Message record ───────────────────────────────────────────────────
    const message = new Message({
      ticket: ticket._id,
      senderType: 'customer',
      body: safeBody,
      subject,
      fromEmail,
      toEmail: process.env.GMAIL_USER,
      gmailMessageId: messageId || `imap-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      attachments
    });
    await message.save();
    console.log(`[Gmail] Message saved (${message._id}) for ${ticket.ticketNumber}`);

    await ActivityLog.create({
      ticket: ticket._id, user: null,
      action: 'customer_email', actionType: 'comment',
      description: `Email received from ${fromEmail}`
    });

    if (ioInstance) {
      const populated = await Ticket.findById(ticket._id)
        .populate('customer', 'name email')
        .populate('assignedAgent', 'name avatar status');
      ioInstance.emit('ticket:created', populated);
      ioInstance.emit('message:added', { ticketId: ticket._id.toString(), message });
    }

    return { ticket, message };
  } catch (err) {
    console.error('[Gmail] handleIncomingEmail error:', err.message, err.stack);
    throw err;
  }
};

// ─── IMAP fetch ───────────────────────────────────────────────────────────────
// Strategy: search UNSEEN only (keeps Gmail highlight intact = unread in Gmail UI)
// but set markSeen:false so Gmail never marks them read.
// Our DB dedup + in-memory set prevent duplicate ticket creation across polls.
const fetchNewEmails = () => new Promise((resolve, reject) => {
  const imap = new Imap({
    user: process.env.GMAIL_USER,
    password: process.env.GMAIL_APP_PASSWORD,
    host: 'imap.gmail.com', port: 993, tls: true,
    tlsOptions: { rejectUnauthorized: false }
  });

  const rawEmails = [];

  imap.once('ready', () => {
    imap.openBox('INBOX', false, (err) => {
      if (err) { imap.end(); return reject(err); }

      const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const d = SERVER_START_DATE;
      const sinceStr = `${d.getDate()}-${months[d.getMonth()]}-${d.getFullYear()}`;

      // UNSEEN + SINCE server-start-date:
      // - UNSEEN: only emails still unread in Gmail → Gmail highlight is preserved
      // - markSeen: false: we never touch the Gmail read/unread flag
      // - DB dedup: if our app already processed it (and saved a Message), skip
      // - in-memory set: within the same server run, skip previously processed IDs
      imap.search(['UNSEEN', ['SINCE', sinceStr]], (err, uids) => {
        if (err) { imap.end(); return reject(err); }
        if (!uids || !uids.length) {
          console.log('[Gmail] No new unread emails since server start.');
          imap.end(); return resolve([]);
        }
        console.log(`[Gmail] Found ${uids.length} unread email(s) — checking for new ones…`);

        const fetch = imap.fetch(uids, { bodies: '', markSeen: false }); // ← NEVER marks read

        fetch.on('message', (msg) => {
          let raw = '';
          msg.on('body', (stream) => { stream.on('data', c => { raw += c.toString('utf8'); }); });
          msg.once('end', () => { rawEmails.push(raw); });
        });
        fetch.once('error', e => console.error('[Gmail] Fetch error:', e.message));
        fetch.once('end', () => { imap.end(); });
      });
    });
  });

  imap.once('end', async () => {
    const results = [];
    for (const raw of rawEmails) {
      try {
        const parsed = await simpleParser(raw);
        // ── Save inbound attachments to disk & build URL paths ─────────────────
        const savedAttachments = [];
        for (const att of (parsed.attachments || [])) {
          if (!att.content || !att.filename) continue;
          try {
            const timestamp  = Date.now();
            const random     = Math.random().toString(36).substring(2, 8);
            const ext        = path.extname(att.filename) || '';
            const safeName   = path.basename(att.filename, ext)
              .replace(/[^a-zA-Z0-9_-]/g, '_')
              .substring(0, 60);
            const diskName   = `${timestamp}-${random}-${safeName}${ext}`;
            const diskPath   = path.join(UPLOADS_DIR, diskName);
            fs.writeFileSync(diskPath, att.content);
            savedAttachments.push({
              url:          `/uploads/messages/${diskName}`,
              originalName: att.filename,
              mimeType:     att.contentType || 'application/octet-stream',
              size:         att.size || att.content.length
            });
            console.log(`[Gmail] Saved attachment: ${diskName} (${att.filename})`);
          } catch (attErr) {
            console.error('[Gmail] Failed to save attachment:', att.filename, attErr.message);
          }
        }

        results.push({
          from: parsed.from?.text || '',
          subject: parsed.subject || '(No Subject)',
          body: extractBody(parsed),
          messageId: parsed.messageId,
          attachments: savedAttachments   // [{url, originalName, mimeType, size}]
        });
      } catch (e) { console.error('[Gmail] Parse error:', e.message); }
    }
    resolve(results);
  });

  imap.once('error', (err) => { console.error('[Gmail] IMAP error:', err.message); reject(err); });
  imap.connect();
});

const pollGmailForNewEmails = async () => {
  try {
    const emails = await fetchNewEmails();
    let processed = 0;
    for (const email of emails) {
      const result = await handleIncomingEmail(email);
      if (result) processed++;
    }
    if (processed > 0) console.log(`[Gmail] Created/updated ${processed} ticket(s).`);
  } catch (err) {
    console.error('[Gmail] Poll error:', err.message);
  }
};

// ─── Send reply ───────────────────────────────────────────────────────────────
const sendEmailReply = async (ticketId, body, attachments = [], agentUserId = null, ccEmails = [], bccEmails = []) => {
  if (!transporter) initializeTransporter();

  const ticket = await Ticket.findById(ticketId).populate('customer');
  if (!ticket || !ticket.customer) throw new Error('Ticket or customer not found');

  const subject = `RE: [${ticket.ticketNumber}] ${ticket.subject}`;
  const toEmail = ticket.customer.email;
  const htmlBody = `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#333;line-height:1.6;">
      <p>${body.replace(/\n/g, '<br>')}</p>
      <hr style="border:none;border-top:1px solid #eee;margin:20px 0;">
      <p style="color:#888;font-size:12px;">
        Ticket: <strong>${ticket.ticketNumber}</strong><br>
        Reply to this email to continue the conversation.
      </p>
    </div>`;

  // Prepare email options with attachments
  const mailOptions = {
    from: `TradeMAV Support <${process.env.GMAIL_USER}>`,
    to: toEmail,
    cc: ccEmails.join(','),
    bcc: bccEmails.join(','),
    subject,
    html: htmlBody,
    replyTo: process.env.GMAIL_USER
  };

  // Add attachments if provided — accepts rich objects {url,originalName,mimeType,size}
  // OR legacy plain URL strings. Both are resolved to disk paths.
  if (attachments && attachments.length > 0) {
    mailOptions.attachments = attachments
      .map(att => {
        // Normalise: could be a rich object or a plain URL string (legacy)
        const url      = typeof att === 'string' ? att : att.url;
        const name     = typeof att === 'object' ? (att.originalName || path.basename(url)) : path.basename(url);
        const mimeType = typeof att === 'object' ? att.mimeType : undefined;
        if (!url) return null;
        const filePath = path.join(__dirname, '../../public', url);
        if (!fs.existsSync(filePath)) {
          console.warn('[Gmail] Attachment file not found on disk, skipping:', filePath);
          return null;
        }
        return { path: filePath, filename: name, contentType: mimeType };
      })
      .filter(Boolean);
  }

  const result = await transporter.sendMail(mailOptions);
  console.log('[Gmail] Reply sent to', toEmail, 'with', attachments.length, 'attachment(s)');

  // Normalise attachments to rich objects before saving to DB
  const normalizedAttachments = (attachments || []).map(att => {
    if (typeof att === 'string') {
      return { url: att, originalName: path.basename(att), mimeType: '', size: 0 };
    }
    return att;
  });

  const message = new Message({
    ticket: ticketId,
    sender: agentUserId,
    senderType: 'agent',
    body,
    attachments: normalizedAttachments,
    subject,
    toEmail,
    ccEmail: ccEmails,
    bccEmail: bccEmails,
    gmailMessageId: result.messageId
  });
  await message.save();

  ticket.updatedAt = new Date();
  if (!ticket.firstResponseTime) ticket.firstResponseTime = new Date();
  await ticket.save();

  await ActivityLog.create({
    ticket: ticketId,
    user: agentUserId,
    action: 'email_reply_sent',
    actionType: 'comment',
    description: `Email reply sent to ${toEmail}`
  });

  if (ioInstance) {
    const pop = await Message.findById(message._id).populate('sender', 'name avatar');
    ioInstance.emit('message:added', { ticketId: ticketId.toString(), message: pop });
  }

  return { success: true, messageId: result.messageId, message };
};

// ─── Start service ────────────────────────────────────────────────────────────
const startPollingService = (io) => {
  if (io) setSocketIO(io);
  initializeTransporter();
  const ms = parseInt(process.env.GMAIL_POLLING_INTERVAL, 10) || 30000;
  console.log(`[Gmail] Polling every ${ms / 1000}s — emails stay UNREAD in Gmail`);
  pollGmailForNewEmails();
  return setInterval(pollGmailForNewEmails, ms);
};

module.exports = {
  setSocketIO, initializeTransporter, sendEmailReply,
  handleIncomingEmail, startPollingService,
  parseEmailAddress, findOrCreateCustomer
};
