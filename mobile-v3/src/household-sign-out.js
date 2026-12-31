export async function householdSignOutFeedback(client) {
  try {
    const { confirmed } = await client.signOut();
    return confirmed ? 'Signed out.' :
      'Signed out on this phone. Server sign-out is unconfirmed. Sign in and check Signed-in sessions under People & access.';
  } catch {
    return 'Could not confirm that the saved sign-in was cleared. Check your sessions before leaving this phone.';
  }
}
