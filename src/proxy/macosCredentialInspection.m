#import <Foundation/Foundation.h>
#import <Security/Security.h>

static NSString *const unavailable = @"unavailable";
static NSString *const incompatible = @"incompatible";

static NSArray<NSString *> *decodePartitions(NSString *description) {
  NSData *hex = [description dataUsingEncoding:NSASCIIStringEncoding];
  if (!hex.length || hex.length % 2 || hex.length > 16384) return nil;
  const unsigned char *source = hex.bytes;
  NSMutableData *data = [NSMutableData dataWithLength:hex.length / 2];
  unsigned char *target = data.mutableBytes;
  for (NSUInteger i = 0; i < hex.length; i++) {
    unsigned char c = source[i];
    unsigned char digit;
    if (c >= '0' && c <= '9') digit = c - '0';
    else if (c >= 'a' && c <= 'f') digit = c - 'a' + 10;
    else if (c >= 'A' && c <= 'F') digit = c - 'A' + 10;
    else return nil;
    target[i / 2] = (target[i / 2] << 4) | digit;
  }
  id plist = [NSPropertyListSerialization propertyListWithData:data options:NSPropertyListImmutable format:NULL error:NULL];
  if (![plist isKindOfClass:NSDictionary.class] || [plist count] != 1) return nil;
  id partitions = plist[@"Partitions"];
  if (![partitions isKindOfClass:NSArray.class] || ![partitions count]) return nil;
  for (id partition in partitions) {
    if (![partition isKindOfClass:NSString.class]) return nil;
  }
  return partitions;
}

static NSString *classifyAccess(SecAccessRef access) {
  CFArrayRef aclRefs = NULL;
  OSStatus status = SecAccessCopyACLList(access, &aclRefs);
  NSArray *acls = CFBridgingRelease(aclRefs);
  if (status != errSecSuccess || !acls) return unavailable;
  unsigned partitions = 0;
  unsigned decrypt = 0;
  for (id entry in acls) {
    if (CFGetTypeID((__bridge CFTypeRef)entry) != SecACLGetTypeID()) return unavailable;
    SecACLRef acl = (__bridge SecACLRef)entry;
    NSArray *actions = CFBridgingRelease(SecACLCopyAuthorizations(acl));
    if (!actions.count) return unavailable;
    if ([actions containsObject:(__bridge NSString *)kSecACLAuthorizationAny]) return incompatible;
    BOOL isPartition = [actions containsObject:(__bridge NSString *)kSecACLAuthorizationPartitionID];
    BOOL isDecrypt = [actions containsObject:(__bridge NSString *)kSecACLAuthorizationDecrypt];
    if (!isPartition && !isDecrypt) continue;

    CFArrayRef appRefs = NULL;
    CFStringRef descriptionRef = NULL;
    SecKeychainPromptSelector prompts = 0;
    status = SecACLCopyContents(acl, &appRefs, &descriptionRef, &prompts);
    NSArray *apps = CFBridgingRelease(appRefs);
    NSString *description = CFBridgingRelease(descriptionRef);
    if (status != errSecSuccess) return unavailable;
    if (isPartition) {
      if (++partitions != 1 || actions.count != 1) return incompatible;
      NSArray<NSString *> *list = decodePartitions(description);
      if (!list) return unavailable;
      if (![list isEqualToArray:@[@"apple-tool:"]]) return incompatible;
    } else {
      if (++decrypt != 1 || prompts != 0 || apps.count != 1) return incompatible;
      CFTypeRef app = (__bridge CFTypeRef)apps[0];
      if (CFGetTypeID(app) != SecTrustedApplicationGetTypeID()) return unavailable;
      CFDataRef pathRef = NULL;
      status = SecTrustedApplicationCopyData((SecTrustedApplicationRef)app, &pathRef);
      NSData *path = CFBridgingRelease(pathRef);
      if (status != errSecSuccess || !path) return unavailable;
      // Security.framework's trusted-application path includes the terminating NUL.
      static const char security[] = "/usr/bin/security";
      if (path.length != sizeof(security) || memcmp(path.bytes, security, sizeof(security))) return incompatible;
    }
  }
  return partitions == 1 && decrypt == 1 ? @"apple-tool" : incompatible;
}

static NSString *inspect(NSArray *keychains, SecKeychainRef defaultKeychain, const char *service, const char *account) {
  SecKeychainAttribute attributes[] = {
    {kSecServiceItemAttr, (UInt32)strlen(service), (void *)service},
    {kSecAccountItemAttr, (UInt32)strlen(account), (void *)account},
  };
  SecKeychainAttributeList query = {2, attributes};
  BOOL hasDefault = NO;
  BOOL inDefault = NO;
  id match = nil;
  for (id value in keychains) {
    if (CFGetTypeID((__bridge CFTypeRef)value) != SecKeychainGetTypeID()) return unavailable;
    SecKeychainRef keychain = (__bridge SecKeychainRef)value;
    BOOL isDefault = CFEqual(keychain, defaultKeychain);
    if (isDefault && hasDefault) return unavailable;
    hasDefault |= isDefault;
    SecKeychainStatus required = kSecReadPermStatus;
    if (isDefault) required |= kSecUnlockStateStatus | kSecWritePermStatus;
    SecKeychainStatus flags = 0;
    if (SecKeychainGetStatus(keychain, &flags) != errSecSuccess || (flags & required) != required) return unavailable;

    SecKeychainSearchRef cursor = NULL;
    OSStatus status = SecKeychainSearchCreateFromAttributes(keychain, kSecGenericPasswordItemClass, &query, &cursor);
    id ownedCursor = CFBridgingRelease(cursor);
    if (status != errSecSuccess || !ownedCursor) return unavailable;
    for (;;) {
      SecKeychainItemRef item = NULL;
      status = SecKeychainSearchCopyNext((__bridge SecKeychainSearchRef)ownedCursor, &item);
      id candidate = CFBridgingRelease(item);
      if (status == errSecItemNotFound && !candidate) break;
      if (status != errSecSuccess || !candidate) return unavailable;
      if (match) return incompatible;
      match = candidate;
      inDefault = isDefault;
    }
  }
  if (!hasDefault) return unavailable;
  if (!match) return @"absent";
  if (!inDefault) return incompatible;

  SecKeychainItemRef item = (__bridge SecKeychainItemRef)match;
  SecKeychainAttribute label = {kSecLabelItemAttr, 0, NULL};
  SecKeychainAttributeList labelOnly = {1, &label};
  // An update through security resets the label to service; admit only a no-op.
  OSStatus status = SecKeychainItemCopyContent(item, NULL, &labelOnly, NULL, NULL);
  if (status != errSecSuccess) return unavailable;
  BOOL labelMatches = label.length == strlen(service) && label.data && !memcmp(label.data, service, label.length);
  if (SecKeychainItemFreeContent(&labelOnly, NULL) != errSecSuccess) return unavailable;
  if (!labelMatches) return incompatible;

  SecAccessRef accessRef = NULL;
  status = SecKeychainItemCopyAccess(item, &accessRef);
  id access = CFBridgingRelease(accessRef);
  return status == errSecSuccess && access ? classifyAccess((__bridge SecAccessRef)access) : unavailable;
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    NSString *result = unavailable;
    if (argc == 3 && argv[1][0] && argv[2][0] && SecKeychainSetUserInteractionAllowed(false) == errSecSuccess) {
      CFArrayRef searchRef = NULL;
      OSStatus searchStatus = SecKeychainCopySearchList(&searchRef);
      NSArray *keychains = CFBridgingRelease(searchRef);
      SecKeychainRef defaultRef = NULL;
      OSStatus defaultStatus = SecKeychainCopyDefault(&defaultRef);
      id defaultKeychain = CFBridgingRelease(defaultRef);
      if (searchStatus == errSecSuccess && keychains.count && defaultStatus == errSecSuccess && defaultKeychain) {
        result = inspect(keychains, (__bridge SecKeychainRef)defaultKeychain, argv[1], argv[2]);
      }
    }
    puts(result.UTF8String);
  }
  return 0;
}
