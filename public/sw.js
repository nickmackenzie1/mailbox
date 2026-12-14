self.addEventListener("push", event => {
  let data = {};
  try { data = event.data.json(); } catch {}
  event.waitUntil(self.registration.showNotification(data.title || "Mailbox", {body:data.body || "You have a new update.",icon:"/icon.svg",data:{url:"/"}}));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(clients => {
    const client = clients.find(c => new URL(c.url).origin === self.location.origin);
    return client ? client.focus() : self.clients.openWindow("/");
  }));
});
