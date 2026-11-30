#define main meridianCredentialInspectionMain
#include "../proxy/macosCredentialInspection.m"
#undef main

static id createTrustedApplication(const char *path) {
  SecTrustedApplicationRef app;
  if (SecTrustedApplicationCreateFromPath(path, &app) != errSecSuccess) abort();
  return CFBridgingRelease(app);
}

static void addACL(SecAccessRef access, CFStringRef action, CFStringRef description) {
  SecACLRef acl;
  if (SecACLCreateWithSimpleContents(access, NULL, description, 0, &acl) != errSecSuccess) abort();
  NSArray *actions = @[(__bridge NSString *)action];
  if (SecACLUpdateAuthorizations(acl, (__bridge CFArrayRef)actions) != errSecSuccess) abort();
  CFRelease(acl);
}

static NSString *makePartition(NSArray<NSString *> *partitions) {
  NSData *data = [NSPropertyListSerialization dataWithPropertyList:@{@"Partitions": partitions}
    format:NSPropertyListXMLFormat_v1_0 options:0 error:NULL];
  if (!data) abort();
  NSMutableString *hex = [NSMutableString string];
  const unsigned char *bytes = data.bytes;
  for (NSUInteger i = 0; i < data.length; i++) [hex appendFormat:@"%02x", (unsigned)bytes[i]];
  return hex;
}

static void check(NSString *name, NSArray *apps, NSArray<NSString *> *partitionDescriptions, NSString *expected) {
  SecAccessRef access;
  if (SecAccessCreate(CFSTR("meridian-metadata-fixture"), (__bridge CFArrayRef)apps, &access) != errSecSuccess) abort();
  for (NSString *description in partitionDescriptions) {
    addACL(access, kSecACLAuthorizationPartitionID, (__bridge CFStringRef)description);
  }
  NSString *result = classifyAccess(access);
  CFRelease(access);
  printf("%s %s\n", name.UTF8String, result.UTF8String);
  if (![result isEqualToString:expected]) exit(1);
}

int main(void) {
  @autoreleasepool {
    if (SecKeychainSetUserInteractionAllowed(false) != errSecSuccess) abort();
    id security = createTrustedApplication("/usr/bin/security");
    id codesign = createTrustedApplication("/usr/bin/codesign");
    NSString *apple = makePartition(@[@"apple-tool:"]);
    check(@"owned", @[security], @[apple], @"apple-tool");
    check(@"wrong-app", @[codesign], @[apple], @"incompatible");
    check(@"extra-app", @[security, codesign], @[apple], @"incompatible");
    check(@"team-only", @[security], @[makePartition(@[@"teamid:AAAAAAAAAA"])], @"incompatible");
    check(@"mixed-partition", @[security], @[makePartition(@[@"apple-tool:", @"teamid:AAAAAAAAAA"])], @"incompatible");
    check(@"no-partition", @[security], @[], @"incompatible");
    check(@"multiple-partition-entries", @[security], @[apple, apple], @"incompatible");
    check(@"malformed-partition", @[security], @[@"000nothex"], @"unavailable");
  }
  return 0;
}
