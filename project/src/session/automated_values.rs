use super::*;

impl Session {
    /// One display lease, fenced to both the project and the channel incarnation.
    /// No project edit, history entry or gesture is created by a read.
    pub fn automated_values(
        &self,
        generation: u64,
        channel: u32,
        expected_instance: Option<u64>,
    ) -> Option<grooviq_engine::AutomationMeter> {
        if generation != self.generation {
            return None;
        }
        let controller = lock(&self.controller);
        let instance = controller.channel_instance(ChannelId(channel))?;
        if expected_instance.is_some_and(|expected| expected != instance) {
            return None;
        }
        controller.live_shared().automation_meter(instance)
    }
}
