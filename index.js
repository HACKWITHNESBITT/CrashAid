const functions = require('firebase-functions');
const admin = require('firebase-admin');
const twilio = require('twilio');
const cors = require('cors');

// Initialize Firebase Admin
admin.initializeApp();

// Initialize Twilio (optional - for SMS)
let twilioClient = null;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
  twilioClient = twilio(
    process.env.TWILIO_ACCOUNT_SID,
    process.env.TWILIO_AUTH_TOKEN
  );
}

// CORS middleware
const corsHandler = cors({ origin: true });

/**
 * Send Emergency Alert via SMS
 * Called when user confirms crash or auto-alert triggers
 */
exports.sendEmergencyAlert = functions.https.onCall(async (data, context) => {
  try {
    const { userId, crashEvent, contacts } = data;
    
    if (!userId || !crashEvent || !contacts?.length) {
      throw new functions.https.HttpsError('invalid-argument', 'Missing required parameters');
    }

    // Get user data
    const userDoc = await admin.firestore().collection('users').doc(userId).get();
    if (!userDoc.exists) {
      throw new functions.https.HttpsError('not-found', 'User not found');
    }
    const user = userDoc.data();

    // Format emergency message
    const mapsLink = `https://maps.google.com/?q=${crashEvent.location.latitude},${crashEvent.location.longitude}`;
    const message = `🚨 EMERGENCY ALERT 🚨\n\n` +
      `User: ${user.name}\n` +
      `Phone: ${user.phone}\n` +
      `Time: ${new Date(crashEvent.timestamp).toLocaleString()}\n` +
      `Location: ${mapsLink}\n` +
      `Speed at impact: ${crashEvent.speedAtImpact} km/h\n` +
      `G-Force: ${crashEvent.gForce.toFixed(2)}g\n\n` +
      `This is an automated emergency message from CrashAid. ` +
      `Please respond immediately or contact authorities.`;

    // Send SMS to all contacts
    const sentMessages = [];
    for (const contact of contacts) {
      try {
        if (twilioClient) {
          // Use Twilio if configured
          await twilioClient.messages.create({
            body: message,
            from: process.env.TWILIO_FROM_NUMBER,
            to: contact.phone,
          });
        } else {
          // Log for demo purposes
          console.log(`[DEMO] Would send SMS to ${contact.name} at ${contact.phone}:`, message);
        }
        sentMessages.push({ contact, success: true });
      } catch (error) {
        console.error(`Failed to send SMS to ${contact.name}:`, error);
        sentMessages.push({ contact, success: false, error: error.message });
      }
    }

    // Log alert to Firestore
    await admin.firestore().collection('emergencyAlerts').add({
      userId,
      crashEvent,
      contacts,
      message,
      sentAt: admin.firestore.FieldValue.serverTimestamp(),
      results: sentMessages,
    });

    // Update crash event status
    await admin.firestore().collection('crashEvents').doc(crashEvent.id).update({
      status: 'alert_sent',
      responded: true,
    });

    return {
      success: true,
      sentCount: sentMessages.filter(m => m.success).length,
      total: contacts.length,
      results: sentMessages,
    };
  } catch (error) {
    console.error('Error sending emergency alert:', error);
    throw new functions.https.HttpsError('internal', error.message);
  }
});

/**
 * Get Emergency Contacts for a User
 */
exports.getEmergencyContacts = functions.https.onCall(async (data, context) => {
  try {
    const { userId } = data;
    
    if (!userId) {
      throw new functions.https.HttpsError('invalid-argument', 'User ID required');
    }

    const contactsSnapshot = await admin.firestore()
      .collection('emergencyContacts')
      .where('userId', '==', userId)
      .get();

    const contacts = contactsSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    }));

    return { contacts };
  } catch (error) {
    console.error('Error getting contacts:', error);
    throw new functions.https.HttpsError('internal', error.message);
  }
});

/**
 * Add Emergency Contact
 */
exports.addEmergencyContact = functions.https.onCall(async (data, context) => {
  try {
    const { userId, contact } = data;
    
    if (!userId || !contact) {
      throw new functions.https.HttpsError('invalid-argument', 'Missing required parameters');
    }

    const newContact = {
      ...contact,
      userId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const docRef = await admin.firestore()
      .collection('emergencyContacts')
      .add(newContact);

    return { id: docRef.id, ...newContact };
  } catch (error) {
    console.error('Error adding contact:', error);
    throw new functions.https.HttpsError('internal', error.message);
  }
});

/**
 * Remove Emergency Contact
 */
exports.removeEmergencyContact = functions.https.onCall(async (data, context) => {
  try {
    const { contactId } = data;
    
    if (!contactId) {
      throw new functions.https.HttpsError('invalid-argument', 'Contact ID required');
    }

    await admin.firestore()
      .collection('emergencyContacts')
      .doc(contactId)
      .delete();

    return { success: true };
  } catch (error) {
    console.error('Error removing contact:', error);
    throw new functions.https.HttpsError('internal', error.message);
  }
});

/**
 * Log Crash Event
 */
exports.logCrashEvent = functions.https.onCall(async (data, context) => {
  try {
    const { crashEvent } = data;
    
    if (!crashEvent) {
      throw new functions.https.HttpsError('invalid-argument', 'Crash event required');
    }

    const docRef = await admin.firestore()
      .collection('crashEvents')
      .add({
        ...crashEvent,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

    return { id: docRef.id };
  } catch (error) {
    console.error('Error logging crash event:', error);
    throw new functions.https.HttpsError('internal', error.message);
  }
});

/**
 * Update Crash Event Status
 */
exports.updateCrashStatus = functions.https.onCall(async (data, context) => {
  try {
    const { crashId, status } = data;
    
    if (!crashId || !status) {
      throw new functions.https.HttpsError('invalid-argument', 'Crash ID and status required');
    }

    await admin.firestore()
      .collection('crashEvents')
      .doc(crashId)
      .update({
        status,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

    return { success: true };
  } catch (error) {
    console.error('Error updating crash status:', error);
    throw new functions.https.HttpsError('internal', error.message);
  }
});

/**
 * Webhook endpoint for Africa's Talking SMS (if using their API)
 */
exports.africasTalkingWebhook = functions.https.onRequest((req, res) => {
  corsHandler(req, res, async () => {
    try {
      const { message, phoneNumber, to, text } = req.body;
      
      // Log incoming SMS
      await admin.firestore().collection('smsLogs').add({
        from: phoneNumber,
        to,
        message: message || text,
        receivedAt: admin.firestore.FieldValue.serverTimestamp(),
        direction: 'incoming',
      });

      res.status(200).send({ status: 'received' });
    } catch (error) {
      console.error('Webhook error:', error);
      res.status(500).send({ error: 'Internal server error' });
    }
  });
});

module.exports = {
  sendEmergencyAlert: functions.region('us-central1').https.onCall(async (data, context) => {
    // Implementation inline above
    const { userId, crashEvent, contacts } = data;
    if (!userId || !crashEvent || !contacts?.length) {
      throw new functions.https.HttpsError('invalid-argument', 'Missing required parameters');
    }
    const userDoc = await admin.firestore().collection('users').doc(userId).get();
    if (!userDoc.exists) {
      throw new functions.https.HttpsError('not-found', 'User not found');
    }
    const user = userDoc.data();
    const mapsLink = `https://maps.google.com/?q=${crashEvent.location.latitude},${crashEvent.location.longitude}`;
    const message = `🚨 EMERGENCY ALERT 🚨\n\nUser: ${user.name}\nPhone: ${user.phone}\nTime: ${new Date(crashEvent.timestamp).toLocaleString()}\nLocation: ${mapsLink}\nSpeed at impact: ${crashEvent.speedAtImpact} km/h\nG-Force: ${crashEvent.gForce.toFixed(2)}g\n\nThis is an automated emergency message from CrashAid.`;
    const sentMessages = [];
    for (const contact of contacts) {
      try {
        if (twilioClient) {
          await twilioClient.messages.create({
            body: message,
            from: process.env.TWILIO_FROM_NUMBER,
            to: contact.phone,
          });
        } else {
          console.log(`[DEMO] SMS to ${contact.name} (${contact.phone}):`, message);
        }
        sentMessages.push({ contact, success: true });
      } catch (error) {
        sentMessages.push({ contact, success: false, error: error.message });
      }
    }
    await admin.firestore().collection('emergencyAlerts').add({
      userId, crashEvent, contacts, message,
      sentAt: admin.firestore.FieldValue.serverTimestamp(),
      results: sentMessages,
    });
    await admin.firestore().collection('crashEvents').doc(crashEvent.id).update({
      status: 'alert_sent', responded: true,
    });
    return { success: true, sentCount: sentMessages.filter(m => m.success).length, total: contacts.length, results: sentMessages };
  }),
};
